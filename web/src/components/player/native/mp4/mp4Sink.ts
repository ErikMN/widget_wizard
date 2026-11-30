/* MediaSource sink for pushed fragmented MP4 segments.
 *
 * WebSocket delivery cannot be paused like an HTTP reader. Bound the
 * waiting data and end playback on overflow rather than drop samples.
 * SourceBuffer appends and removals are serialized through updateend.
 * Separate track queues allow either buffer to progress independently.
 * See the W3C Media Source Extensions specification.
 */
import type { Mp4Segment } from './avcMuxer';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';

import { MAX_PENDING_BYTES, MAX_PENDING_SEGMENTS } from './mp4QueueLimits';

const BUFFER_BEHIND = 10;
const BUFFER_AHEAD = 10;
const QUOTA_BUFFER_BEHIND = 5;

interface QueueEntry {
  readonly segment: Mp4Segment;
  retried: boolean;
}

interface TrackBuffer {
  readonly queue: QueueEntry[];
  readonly randomAccessPoints: number[];
  readonly runStarts: number[];
  buffer?: SourceBuffer;
  mime?: string;
  active?: Mp4Segment;
  hasMedia: boolean;
}

const createTrackBuffer = (): TrackBuffer => ({
  queue: [],
  randomAccessPoints: [],
  runStarts: [],
  hasMedia: false
});

export const createMp4Sink = (
  video: HTMLVideoElement,
  onEnded: () => void,
  onError: (error: unknown) => void,
  options?: { readonly separateTracks: boolean }
) => {
  if (typeof MediaSource === 'undefined') {
    throw new Error('MediaSource is unavailable');
  }
  const source = new MediaSource();
  const videoTrack = createTrackBuffer();
  const audioTrack = options?.separateTracks ? createTrackBuffer() : undefined;
  const tracks = audioTrack ? [videoTrack, audioTrack] : [videoTrack];
  let queuedBytes = 0;
  let queuedSegments = 0;
  let busy: TrackBuffer | undefined;
  let nextTrack = 0;
  let waiting = true;
  let url: string | undefined;
  let stopped = false;
  let finishing = false;
  let mediaEnded = false;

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
    queuedBytes = 0;
    queuedSegments = 0;
    busy = undefined;
    for (const track of tracks) {
      track.queue.length = 0;
      track.active = undefined;
      track.randomAccessPoints.length = 0;
      track.runStarts.length = 0;
      track.buffer?.removeEventListener('updateend', onUpdate);
      track.buffer?.removeEventListener('error', onBufferError);
      track.buffer?.removeEventListener('abort', onBufferError);
      track.buffer = undefined;
    }
    source.removeEventListener('sourceopen', onOpen);
    source.removeEventListener('sourceclose', onClose);
    video.removeEventListener('timeupdate', pump);
    video.removeEventListener('waiting', onWaiting);
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('ended', onVideoEnded);
    video.removeEventListener('error', onVideoError);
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
  const onBufferError = () =>
    fail(new Error('MP4 SourceBuffer operation failed'));
  const onVideoEnded = () => {
    if (!stopped && mediaEnded) {
      stop();
      onEnded();
    }
  };
  const onUpdate = (event: Event) => {
    if (!busy || event.currentTarget !== busy.buffer) {
      return;
    }
    const track = busy;
    if (track.active) {
      if (!track.active.initialization) {
        track.hasMedia = true;
      }
      const time = track.active.randomAccessTime;
      if (time !== undefined) {
        track.randomAccessPoints.push(time);
        if (track.active.startsRun) {
          track.runStarts.push(time);
        }
      }
      queuedBytes -= track.active.bytes.byteLength;
      queuedSegments--;
      track.active = undefined;
    }
    busy = undefined;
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
  const advanceAcrossGap = () => {
    const videoRanges = videoTrack.buffer?.buffered;
    const audioRanges = audioTrack?.buffer?.buffered;
    if (!waiting || !videoRanges || (audioTrack && !audioRanges)) {
      return;
    }

    /* Examine the first common range at or after the playhead. Do not
     * discard a video random access point merely because audio is late.
     */
    /* MSE section 10.2 extends each final range to the longest
     * buffered end only after endOfStream. Range starts still need
     * their original run boundaries.
     */
    const finalEnd =
      mediaEnded && videoRanges.length && audioRanges?.length
        ? Math.max(
            videoRanges.end(videoRanges.length - 1),
            audioRanges.end(audioRanges.length - 1)
          )
        : undefined;
    const rangeEnd = (ranges: TimeRanges, index: number) =>
      finalEnd !== undefined && index === ranges.length - 1
        ? finalEnd
        : ranges.end(index);
    let v = 0;
    let a = 0;
    while (v < videoRanges.length && (!audioRanges || a < audioRanges.length)) {
      const start = audioRanges
        ? Math.max(videoRanges.start(v), audioRanges.start(a))
        : videoRanges.start(v);
      const end = audioRanges
        ? Math.min(rangeEnd(videoRanges, v), rangeEnd(audioRanges, a))
        : videoRanges.end(v);
      if (start < end && end > video.currentTime) {
        /* Confirm each future range at its own start, even if another
         * track begins later and determines the common range start.
         */
        const reachable = (track: TrackBuffer, rangeStart: number) =>
          rangeStart <= video.currentTime ||
          track.runStarts.some((time) => Math.abs(time - rangeStart) <= tick);
        if (
          start > video.currentTime &&
          reachable(videoTrack, videoRanges.start(v)) &&
          (!audioTrack ||
            (audioRanges && reachable(audioTrack, audioRanges.start(a))))
        ) {
          video.currentTime = start;
        }
        return;
      }
      if (
        !audioRanges ||
        rangeEnd(videoRanges, v) <= rangeEnd(audioRanges, a)
      ) {
        v++;
      } else {
        a++;
      }
    }
  };

  /* MSE section 5.5.9 may extend removal to the next random access
   * point. Require an appended, still-buffered random access sample
   * behind the playhead before removing media from this track.
   */
  const removalEnd = (
    track: TrackBuffer,
    ranges: TimeRanges,
    cutoff: number
  ) => {
    if (!ranges.length) {
      return undefined;
    }
    let end: number | undefined;
    for (const point of track.randomAccessPoints) {
      if (
        point <= cutoff &&
        point - ranges.start(0) >= 1 &&
        contains(ranges, point)
      ) {
        /* Stay below the random access sample even if the browser
         * rounds its timestamp down by one video clock tick.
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
      seconds += Math.max(
        0,
        ranges.end(i) - Math.max(video.currentTime, ranges.start(i))
      );
    }
    return seconds;
  };
  const onOpen = () => {
    revokeUrl();
    pump();
  };

  /* Allocate every selected SourceBuffer before appending any
   * initialization. Chromium rejects new buffers once its demuxer
   * has initialized, even if the additional codec is supported.
   */
  const prepareBuffers = (): boolean => {
    if (tracks.every((track) => track.buffer)) {
      return true;
    }
    if (tracks.some((track) => !track.queue.length)) {
      if (finishing) {
        throw new Error('Missing MP4 initialization for a selected track');
      }
      return false;
    }
    for (const track of tracks) {
      const { segment } = track.queue[0];
      if (
        !segment.initialization ||
        !MediaSource.isTypeSupported(segment.mime)
      ) {
        throw new Error('Missing or unsupported MP4 initialization');
      }
    }
    for (const track of tracks) {
      const { segment } = track.queue[0];
      const buffer = source.addSourceBuffer(segment.mime);
      track.buffer = buffer;
      track.mime = segment.mime;
      buffer.addEventListener('updateend', onUpdate);
      buffer.addEventListener('error', onBufferError);
      buffer.addEventListener('abort', onBufferError);
    }
    return true;
  };

  /* Start at most one browser operation per call. A full track must
   * not prevent the other track from receiving its next fragment.
   */
  const pumpTrack = (track: TrackBuffer): boolean => {
    const entry = track.queue[0];
    if (!entry) {
      return false;
    }
    const { segment } = entry;
    const buffer = track.buffer;
    if (!buffer) {
      throw new Error('Missing MP4 SourceBuffer');
    }
    const ranges = buffer.buffered;
    const removeUntil = removalEnd(
      track,
      ranges,
      video.currentTime - BUFFER_BEHIND
    );
    if (removeUntil !== undefined) {
      buffer.remove(0, removeUntil);
      return true;
    }
    /* Once both producers have finished, the shorter track can
     * prevent the playhead from advancing until endOfStream.
     * Drain the already bounded final queue in separate-track mode.
     */
    if (bufferedAhead(ranges) > BUFFER_AHEAD && !(finishing && audioTrack)) {
      return false;
    }
    if (segment.mime !== track.mime) {
      if (
        !segment.initialization ||
        !MediaSource.isTypeSupported(segment.mime)
      ) {
        throw new Error('Unsupported MP4 codec change');
      }
      buffer.changeType(segment.mime);
      track.mime = segment.mime;
    }
    try {
      buffer.appendBuffer(segment.bytes);
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== 'QuotaExceededError' ||
        entry.retried
      ) {
        throw error;
      }
      /* Prepare append may evict coded frames before throwing. Use
       * fresh ranges so removal cannot rely on an evicted access point.
       */
      const reclaimUntil = removalEnd(
        track,
        buffer.buffered,
        video.currentTime - QUOTA_BUFFER_BEHIND
      );
      if (reclaimUntil === undefined) {
        throw error;
      }
      entry.retried = true;
      buffer.remove(0, reclaimUntil);
      return true;
    }
    track.queue.shift();
    track.active = segment;
    return true;
  };

  const pump = () => {
    if (stopped || busy) {
      return;
    }
    try {
      for (const track of tracks) {
        if (track.buffer) {
          prune(track.randomAccessPoints, track.buffer.buffered);
          prune(track.runStarts, track.buffer.buffered);
        }
      }
      advanceAcrossGap();
      if (mediaEnded || source.readyState !== 'open') {
        return;
      }
      if (finishing && audioTrack) {
        /* No more samples can arrive. Detect a missing track even if
         * the other track cannot drain while playback is stalled.
         */
        const hasSamples = (track: TrackBuffer) =>
          track.hasMedia ||
          track.queue.some((entry) => !entry.segment.initialization);
        if (hasSamples(videoTrack) !== hasSamples(audioTrack)) {
          throw new Error('Missing MP4 media for a selected track');
        }
      }
      if (finishing && queuedSegments === 0) {
        mediaEnded = true;
        if (!videoTrack.hasMedia) {
          onVideoEnded();
        } else {
          source.endOfStream();
          if (video.ended) {
            onVideoEnded();
          } else {
            advanceAcrossGap();
          }
        }
        return;
      }
      if (!prepareBuffers()) {
        return;
      }
      for (let i = 0; i < tracks.length; i++) {
        const index = (nextTrack + i) % tracks.length;
        if (pumpTrack(tracks[index])) {
          busy = tracks[index];
          nextTrack = (index + 1) % tracks.length;
          return;
        }
      }
    } catch (error) {
      fail(error);
    }
  };

  const push = (segments: readonly Mp4Segment[]) => {
    if (stopped || finishing) {
      throw new Error('MP4 sink is closed');
    }
    const bytes = segments.reduce(
      (sum, segment) => sum + segment.bytes.byteLength,
      0
    );
    if (
      queuedBytes + bytes > MAX_PENDING_BYTES ||
      queuedSegments + segments.length > MAX_PENDING_SEGMENTS
    ) {
      throw new Error('MP4 append queue exceeds storage limits');
    }
    /* Validate the whole batch before modifying either queue. */
    const destinations = segments.map((segment) => {
      if (!audioTrack && segment.track === undefined) {
        return videoTrack;
      }
      if (audioTrack && segment.track === 'video') {
        return videoTrack;
      }
      if (audioTrack && segment.track === 'audio') {
        return audioTrack;
      }
      throw new Error('Unexpected MP4 segment track');
    });
    for (let i = 0; i < segments.length; i++) {
      destinations[i].queue.push({ segment: segments[i], retried: false });
    }
    queuedBytes += bytes;
    queuedSegments += segments.length;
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
