/* Initial synchronization of timed AVC and AAC samples.
 *
 * RFC 3550 sections 5.1 and 6.4.1 relate the two RTP clocks through
 * sender reports. Do not use packet arrival times as a media clock.
 */
import { createAvcMuxer, type Mp4Segment } from '../mp4/avcMuxer';
import { createMp4MediaOrigin } from '../mp4/mp4MediaOrigin';
import { MAX_PENDING_BYTES, MAX_PENDING_SEGMENTS } from '../mp4/mp4QueueLimits';
import type { AacFormat } from './aac/aacFormat';
import type { AacTrackSample } from './aac/aacTrackTiming';
import type { H264TrackSample } from './h264/h264TrackTiming';
import { H264_CLOCK_RATE } from './h264/h264Timing';
import type { RtcpSenderReport } from './rtcp';
import { rtcpClockOffset } from './rtcpClock';
import { createRtcpTrackClock } from './rtcpTrackClock';

const MAX_STARTUP_BYTES = 32 * 1024 * 1024;

export class AvSyncStartupLimitError extends Error {}

type PendingSample =
  | { readonly track: 'video'; readonly sample: H264TrackSample }
  | { readonly track: 'audio'; readonly sample: AacTrackSample };

/* The caller supplies complete timed samples in track decode order
 * and sender reports from the selected tracks. Sample bytes are
 * read-only for the lifetime of this coordinator. The caller owns
 * the startup deadline, the sink and session termination.
 */
export const createAvSync = (format: AacFormat) => {
  const audioFormat = {
    ...format,
    audioSpecificConfig: new Uint8Array(format.audioSpecificConfig)
  };
  const videoClock = createRtcpTrackClock(H264_CLOCK_RATE);
  const audioClock = createRtcpTrackClock(audioFormat.sampleRate);
  const pending: PendingSample[] = [];
  let pendingBytes = 0;
  /* Reserve the audio initialization before either track arrives. */
  let pendingSegments = 1;
  let firstVideo: H264TrackSample | undefined;
  let firstAudio: AacTrackSample | undefined;
  let muxer: ReturnType<typeof createAvcMuxer> | undefined;
  let closed = false;

  const clearPending = () => {
    pending.length = 0;
    pendingBytes = 0;
    pendingSegments = 1;
    firstVideo = undefined;
    firstAudio = undefined;
  };

  const close = () => {
    closed = true;
    clearPending();
    videoClock.close();
    audioClock.close();
    muxer = undefined;
  };

  const checkOpen = () => {
    if (closed) {
      throw new Error('AV synchronization is closed');
    }
  };

  const emit = (entry: PendingSample, output: Mp4Segment[]) => {
    if (!muxer) {
      throw new Error('Missing synchronized MP4 muxer');
    }
    const segments =
      entry.track === 'video'
        ? muxer.push(entry.sample)
        : muxer.pushAudio(entry.sample);
    for (const segment of segments) {
      output.push(segment);
    }
  };

  const start = (): Mp4Segment[] => {
    const video = videoClock.getAnchor();
    const audio = audioClock.getAnchor();
    if (!firstVideo || !firstAudio || !video || !audio) {
      return [];
    }
    /* Align relative to the first emitted video presentation time.
     * Translate the result back into the video timeline without
     * reconstructing its potentially distant modular RTP clock zero.
     */
    const offset = rtcpClockOffset(video, audio);
    const pts = firstVideo.presentationTimestamp;
    const relative = createMp4MediaOrigin(
      {
        presentationTimestamp: 0,
        decodeTimestamp: firstVideo.decodeTimestamp - pts
      },
      firstAudio,
      audioFormat.sampleRate,
      offset
    );
    const videoOrigin = relative.video + pts;
    if (!Number.isSafeInteger(videoOrigin)) {
      throw new Error('MP4 video origin exceeds integer range');
    }
    const origin = { video: videoOrigin, audio: relative.audio };
    muxer = createAvcMuxer({
      format: audioFormat,
      origin,
      separateTracks: true
    });
    /* Video initialization must precede audio. Preserve decode order
     * within each track and arrival order for the remaining samples.
     */
    const output = muxer.push(firstVideo);
    let skipFirstVideo = true;
    for (const entry of pending) {
      if (entry.track === 'video' && skipFirstVideo) {
        skipFirstVideo = false;
        continue;
      }
      emit(entry, output);
    }
    /* Media bytes do not include MP4 box headers and NAL length fields.
     * Check the actual output before exposing any startup fragments.
     */
    const bytes = output.reduce(
      (sum, segment) => sum + segment.bytes.byteLength,
      0
    );
    if (output.length > MAX_PENDING_SEGMENTS || bytes > MAX_PENDING_BYTES) {
      throw new Error(
        'AV synchronization startup output exceeds storage limits'
      );
    }
    clearPending();
    return output;
  };

  /* Bind on the first selected RTP packet, before timed samples arrive.
   * This prevents unrelated reports from replacing a matching candidate
   * while the depacketizer or video timeline is still buffering.
   */
  const bindSource = (track: PendingSample['track'], ssrc: number) => {
    checkOpen();
    try {
      const clock = track === 'video' ? videoClock : audioClock;
      clock.bindSource(ssrc);
    } catch (error) {
      close();
      throw error;
    }
  };

  const hasAnchor = (track: PendingSample['track']): boolean => {
    checkOpen();
    const clock = track === 'video' ? videoClock : audioClock;
    return clock.getAnchor() !== undefined;
  };

  const push = (entry: PendingSample): Mp4Segment[] => {
    checkOpen();
    try {
      const clock = entry.track === 'video' ? videoClock : audioClock;
      clock.bindSource(entry.sample.unit.ssrc);
      if (muxer) {
        const output: Mp4Segment[] = [];
        emit(entry, output);
        return output;
      }

      let bytes: number;
      let segments = 1;
      if (entry.track === 'video') {
        const sample = entry.sample;
        const { unit } = sample;
        if (!firstVideo) {
          if (
            !sample.startsRun ||
            !unit.isIdr ||
            !Number.isSafeInteger(sample.presentationTimestamp)
          ) {
            throw new Error('Invalid first synchronized AVC sample');
          }
          clock.setAnchor(unit.timestamp);
          firstVideo = sample;
        }
        if (sample.startsRun) {
          segments++;
        }
        bytes =
          unit.nalUnits.reduce((sum, nal) => sum + nal.byteLength, 0) +
          unit.configuration.sps.nal.byteLength +
          unit.configuration.pps.nal.byteLength;
      } else {
        const sample = entry.sample;
        if (!firstAudio) {
          if (sample.decodeTimestamp !== 0n) {
            throw new Error('First synchronized AAC sample must start at zero');
          }
          clock.setAnchor(sample.unit.timestamp);
          firstAudio = sample;
        }
        bytes = sample.unit.data.byteLength;
      }

      if (
        pendingSegments + segments > MAX_PENDING_SEGMENTS ||
        pendingBytes + bytes > MAX_STARTUP_BYTES
      ) {
        throw new AvSyncStartupLimitError(
          'AV synchronization startup exceeds storage limits'
        );
      }
      pending.push(entry);
      pendingBytes += bytes;
      pendingSegments += segments;
      return start();
    } catch (error) {
      close();
      throw error;
    }
  };

  const pushVideo = (sample: H264TrackSample) =>
    push({ track: 'video', sample });
  const pushAudio = (sample: AacTrackSample) =>
    push({ track: 'audio', sample });

  const pushReport = (
    track: PendingSample['track'],
    report: RtcpSenderReport
  ): Mp4Segment[] => {
    checkOpen();
    if (muxer) {
      return [];
    }
    try {
      const clock = track === 'video' ? videoClock : audioClock;
      clock.pushReport(report);
      return start();
    } catch (error) {
      close();
      throw error;
    }
  };

  const finish = () => {
    checkOpen();
    const incomplete = pending.length !== 0;
    close();
    if (incomplete) {
      throw new Error('AV synchronization ended before startup completed');
    }
  };

  return {
    bindSource,
    hasAnchor,
    pushVideo,
    pushAudio,
    pushReport,
    finish,
    close
  };
};
