/* MediaSource sink for pushed fragmented MP4 segments.
 *
 * WebSocket delivery cannot be paused like an HTTP reader. Bound the
 * waiting data and end playback on overflow rather than drop samples.
 * SourceBuffer appends and removals are serialized through updateend.
 * See the W3C Media Source Extensions specification.
 */
import type { Mp4Segment } from './avcMuxer';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';

const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_SEGMENTS = 512;
const BUFFER_BEHIND = 10;
const BUFFER_AHEAD = 10;
const QUOTA_BUFFER_BEHIND = 5;

interface QueueEntry {
  readonly segment: Mp4Segment;
  retried: boolean;
}

export const createMp4Sink = (
  video: HTMLVideoElement,
  onEnded: () => void,
  onError: (error: unknown) => void
) => {
  if (typeof MediaSource === 'undefined') {
    throw new Error('MediaSource is unavailable');
  }
  const source = new MediaSource();
  const queue: QueueEntry[] = [];
  let queuedBytes = 0;
  let active: Mp4Segment | undefined;
  let waiting = true;
  const randomAccessPoints: number[] = [];
  const runStarts: number[] = [];
  let buffer: SourceBuffer | undefined;
  let mime: string | undefined;
  let url: string | undefined;
  let stopped = false;
  let finishing = false;
  let mediaEnded = false;
  let hasMedia = false;

  const revokeUrl = () => {
    if (url !== undefined) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
  };

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    queue.length = 0;
    queuedBytes = 0;
    active = undefined;
    randomAccessPoints.length = 0;
    runStarts.length = 0;
    source.removeEventListener('sourceopen', onOpen);
    source.removeEventListener('sourceclose', onClose);
    video.removeEventListener('timeupdate', pump);
    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('ended', onVideoEnded);
    video.removeEventListener('error', onVideoError);
    buffer?.removeEventListener('updateend', onUpdate);
    buffer?.removeEventListener('error', onBufferError);
    buffer?.removeEventListener('abort', onBufferError);
    video.pause();
    video.removeAttribute('src');
    video.load();
    revokeUrl();
  };

  const fail = (error: unknown) => {
    if (!stopped) {
      stop();
      onError(error);
    }
  };

  const onClose = () => fail(new Error('MediaSource closed'));
  const onVideoError = () => fail(video.error ?? new Error('MP4 video failed'));
  const onBufferError = () => fail(new Error('MP4 SourceBuffer operation failed'));
  const onVideoEnded = () => {
    if (!stopped && mediaEnded) {
      stop();
      onEnded();
    }
  };
  const onUpdate = () => {
    if (active && !active.initialization) {
      hasMedia = true;
    }
    const time = active?.randomAccessTime;
    if (time !== undefined) {
      randomAccessPoints.push(time);
      if (active?.startsRun) {
        runStarts.push(time);
      }
    }
    active = undefined;
    pump();
  };
  const onWaiting = () => {
    waiting = true;
    pump();
  };
  const onPlaying = () => {
    waiting = false;
  };

  /* The browser may round 90 kHz times when exposing buffered ranges.
   * Allow one RTP tick when matching a range start to a known IDR.
   */
  const tick = 1 / H264_CLOCK_RATE;
  const contains = (ranges: TimeRanges, time: number) => {
    for (let i = 0; i < ranges.length; i++) {
      if (time >= ranges.start(i) - tick && time < ranges.end(i)) {
        return true;
      }
    }
    return false;
  };
  const prune = (points: number[], ranges: TimeRanges) => {
    let count = 0;
    for (const point of points) {
      if (contains(ranges, point)) {
        points[count++] = point;
      }
    }
    points.length = count;
  };

  /* Only a confirmed decoding run boundary authorizes a gap jump.
   * A temporary gap between reordered pictures does not.
   */
  const advanceAcrossGap = (ranges: TimeRanges) => {
    if (!waiting) {
      return;
    }
    for (let i = 0; i < ranges.length; i++) {
      if (video.currentTime >= ranges.start(i) && video.currentTime < ranges.end(i)) {
        return;
      }
      const start = ranges.start(i);
      if (start <= video.currentTime) {
        continue;
      }
      if (runStarts.some((time) => Math.abs(time - start) <= tick)) {
        video.currentTime = start;
      }
      return;
    }
  };

  /* MSE section 5.5.9 may extend removal to the next random access
   * point. Require an appended, still-buffered IDR behind the playhead
   * before asking the browser to remove any played media.
   */
  const removalEnd = (ranges: TimeRanges, cutoff: number) => {
    if (!ranges.length) {
      return undefined;
    }
    let end: number | undefined;
    for (const point of randomAccessPoints) {
      if (point <= cutoff && point - ranges.start(0) >= 1 &&
          contains(ranges, point)) {
        /* Stay below the IDR even if the browser rounds its timestamp
         * down by one RTP tick. Removal can then end at that IDR.
         */
        const boundary = point - tick;
        end = end === undefined ? boundary : Math.max(end, boundary);
      }
    }
    return end;
  };

  const bufferedAhead = (ranges: TimeRanges) => {
    let seconds = 0;
    for (let i = 0; i < ranges.length; i++) {
      seconds += Math.max(0, ranges.end(i) - Math.max(video.currentTime, ranges.start(i)));
    }
    return seconds;
  };
  const onOpen = () => {
    revokeUrl();
    pump();
  };

  const pump = () => {
    if (stopped || buffer?.updating) {
      return;
    }
    try {
      if (buffer) {
        const ranges = buffer.buffered;
        prune(randomAccessPoints, ranges);
        prune(runStarts, ranges);
        advanceAcrossGap(ranges);
      }
      if (mediaEnded || source.readyState !== 'open') {
        return;
      }
      const entry = queue[0];
      if (!entry) {
        if (finishing) {
          mediaEnded = true;
          if (!hasMedia) {
            onVideoEnded();
          } else if (buffer) {
            source.endOfStream();
            if (video.ended) {
              onVideoEnded();
            }
          }
        }
        return;
      }
      const { segment } = entry;
      if (!buffer) {
        if (!segment.initialization || !MediaSource.isTypeSupported(segment.mime)) {
          throw new Error('Missing or unsupported MP4 initialization');
        }
        buffer = source.addSourceBuffer(segment.mime);
        mime = segment.mime;
        buffer.addEventListener('updateend', onUpdate);
        buffer.addEventListener('error', onBufferError);
        buffer.addEventListener('abort', onBufferError);
      }
      const ranges = buffer.buffered;
      const removeUntil = removalEnd(ranges, video.currentTime - BUFFER_BEHIND);
      if (removeUntil !== undefined) {
        buffer.remove(0, removeUntil);
        return;
      }
      /* Count actual buffered media, not the time spanned by gaps. */
      if (bufferedAhead(ranges) > BUFFER_AHEAD) {
        return;
      }
      if (segment.mime !== mime) {
        if (!segment.initialization || !MediaSource.isTypeSupported(segment.mime)) {
          throw new Error('Unsupported MP4 codec change');
        }
        buffer.changeType(segment.mime);
        mime = segment.mime;
      }
      try {
        buffer.appendBuffer(segment.bytes);
      } catch (error) {
        const reclaimUntil = removalEnd(ranges, video.currentTime - QUOTA_BUFFER_BEHIND);
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError' ||
            entry.retried || reclaimUntil === undefined) {
          throw error;
        }
        entry.retried = true;
        buffer.remove(0, reclaimUntil);
        return;
      }
      queue.shift();
      queuedBytes -= segment.bytes.byteLength;
      active = segment;
    } catch (error) {
      fail(error);
    }
  };

  const push = (segments: readonly Mp4Segment[]) => {
    if (stopped || finishing) {
      throw new Error('MP4 sink is closed');
    }
    const bytes = segments.reduce((sum, segment) => sum + segment.bytes.byteLength, 0);
    if (queuedBytes + (active?.bytes.byteLength ?? 0) + bytes > MAX_PENDING_BYTES ||
        queue.length + (active ? 1 : 0) + segments.length > MAX_PENDING_SEGMENTS) {
      throw new Error('MP4 append queue exceeds storage limits');
    }
    for (const segment of segments) {
      queue.push({ segment, retried: false });
    }
    queuedBytes += bytes;
    pump();
  };

  const finish = () => {
    if (!stopped && !finishing) {
      finishing = true;
      pump();
    }
  };

  source.addEventListener('sourceopen', onOpen);
  source.addEventListener('sourceclose', onClose);
  video.addEventListener('timeupdate', pump);
  video.addEventListener('waiting', onWaiting);
  video.addEventListener('playing', onPlaying);
  video.addEventListener('ended', onVideoEnded);
  video.addEventListener('error', onVideoError);
  try {
    url = URL.createObjectURL(source);
    video.src = url;
  } catch (error) {
    stop();
    throw error;
  }

  return { push, finish, stop };
};
