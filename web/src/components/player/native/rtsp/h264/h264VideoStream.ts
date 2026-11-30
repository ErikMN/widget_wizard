/* Native RTSP AVC video pipeline.
 *
 * Select a supported AVC payload, assemble pictures, construct sample
 * timing and append fragmented MP4 to the browser. The session owns
 * protocol control; the sink owns MediaSource and its append queue.
 * Optional AAC uses sender reports and separate MediaSource buffers.
 * Recording positions are mapped from the negotiated PLAY response.
 */
import { createAvcMuxer, type Mp4Segment } from '../../mp4/avcMuxer';
import { createAacDepacketizer } from '../aac/aacDepacketizer';
import { createAacMetrics } from '../aac/aacMetrics';
import { parseAacFormat, type AacFormat } from '../aac/aacFormat';
import { createAacTrackTimeline } from '../aac/aacTrackTiming';
import { AvSyncStartupLimitError, createAvSync } from '../avSync';
import { StreamInterruptedError } from '../../streamError';
import { createMp4Sink } from '../../mp4/mp4Sink';
import { parseRtpPacket } from '../rtp';
import { createRtpMetrics } from '../rtpMetrics';
import type { StreamMetrics } from '../../types';
import { parseRtcpPackets } from '../rtcp';
import { startRtspSession } from '../rtspSession';
import {
  readRecordingAnchor,
  recordingMediaOrigin,
  type RecordingAnchor,
  type RecordingClock
} from '../recordingClock';
import type { SdpDescription, SdpPayload, SdpTrack } from '../sdp';
import {
  createH264AccessUnitAssembler,
  type H264AccessUnit
} from './h264AccessUnit';
import { parseH264Format, type H264Format } from './h264Format';
import {
  createH264TrackTimeline,
  H264TimingError,
  type H264TrackSample
} from './h264TrackTiming';
import { H264_CLOCK_RATE } from './h264Timing';
import { createH264Metrics, type H264Metrics } from './h264Metrics';

interface H264StreamOptions {
  readonly audio: boolean;
  readonly recording?: boolean;
  readonly autoRetry?: boolean;
  /* Report the negotiated audio availability before PLAY. */
  readonly onAudioSelected?: (selected: boolean) => void;
  readonly onRecordingClock?: (clock: RecordingClock) => void;
  readonly onMetrics?: (metrics: H264Metrics) => void;
  readonly onTransportMetrics?: (read: () => StreamMetrics) => void;
  readonly onAudioMetrics?: (read: () => StreamMetrics) => void;
}

const startH264Attempt = (
  video: HTMLVideoElement,
  urls: {
    readonly url: string;
    readonly websocketUrl: string;
    readonly tokenUrl: string;
  },
  offset: number,
  onEnded: (retry: boolean) => void,
  options?: H264StreamOptions,
  onAudioStartupFailed?: () => void
): (() => void) => {
  const timeline = createH264TrackTimeline();
  const muxer = createAvcMuxer();
  const metrics = options?.onMetrics ? createH264Metrics() : undefined;
  const transport = createRtpMetrics();
  options?.onTransportMetrics?.(transport.read);
  let audioFormat: AacFormat | undefined;
  let audioMetrics: ReturnType<typeof createAacMetrics> | undefined;
  let audioDepacketizer: ReturnType<typeof createAacDepacketizer> | undefined;
  let audioTimeline: ReturnType<typeof createAacTrackTimeline> | undefined;
  let sync: ReturnType<typeof createAvSync> | undefined;
  let videoControlUri: string | undefined;
  let recordingAnchor: RecordingAnchor | undefined;
  let firstPictureTimestamp: number | undefined;
  let payload: SdpPayload | undefined;
  let format: H264Format | undefined;
  let assembler: ReturnType<typeof createH264AccessUnitAssembler> | undefined;
  let sink: ReturnType<typeof createMp4Sink> | undefined;
  let stopSession: (() => void) | undefined;
  let source: number | undefined;
  let audioSource: number | undefined;
  let videoEnded = false;
  let audioEnded = false;
  let stopped = false;
  let finishing = false;
  let waitingForIdr = false;
  let hasVideoSample = false;
  let emittedMedia = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearTimeout(timer);
    video.removeEventListener('timeupdate', progress);
    stopSession?.();
    stopSession = undefined;
    assembler?.abort();
    assembler = undefined;
    timeline.abort();
    audioDepacketizer?.abort();
    audioDepacketizer = undefined;
    audioTimeline?.close();
    audioTimeline = undefined;
    sync?.close();
    sync = undefined;
    sink?.stop();
    sink = undefined;
  };

  const end = (retry: boolean) => {
    if (!stopped) {
      stop();
      onEnded(retry);
    }
  };

  const recoverAudioStartup = (): boolean => {
    if (
      !stopped &&
      onAudioStartupFailed &&
      sync &&
      hasVideoSample &&
      !emittedMedia
    ) {
      console.warn('AAC synchronization did not start; retrying without audio');
      stop();
      onAudioStartupFailed();
      return true;
    }
    return false;
  };

  const fail = (error: unknown) => {
    if (!stopped) {
      if (error instanceof AvSyncStartupLimitError && recoverAudioStartup()) {
        return;
      }
      console.error('RTP H.264 playback failed:', error);
      end(
        !options?.recording &&
          options?.autoRetry === true &&
          error instanceof StreamInterruptedError
      );
    }
  };

  let lastTime = video.currentTime;
  const armDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!recoverAudioStartup()) {
        fail(new StreamInterruptedError('RTP H.264 playback did not advance'));
      }
    }, 30000);
  };
  const progress = () => {
    if (video.currentTime > lastTime) {
      lastTime = video.currentTime;
      armDeadline();
    }
  };

  const appendSegments = (segments: readonly Mp4Segment[]) => {
    if (stopped || !segments.length) {
      return;
    }
    emittedMedia = true;
    /* Both muxer modes emit the first IDR before other media.
     * In synchronized mode this can happen during an audio packet
     * or sender report, after the first video sample was retained.
     */
    if (recordingAnchor && firstPictureTimestamp !== undefined) {
      const first = segments.find(
        (segment) => !segment.initialization && segment.track !== 'audio'
      );
      if (first?.randomAccessTime !== undefined) {
        const range = recordingAnchor.range;
        const mediaOrigin = recordingMediaOrigin(
          recordingAnchor,
          firstPictureTimestamp,
          first.randomAccessTime,
          H264_CLOCK_RATE
        );
        recordingAnchor = undefined;
        firstPictureTimestamp = undefined;
        if (mediaOrigin !== undefined) {
          options?.onRecordingClock?.({ range, mediaOrigin });
        }
      }
    }
    if (!stopped) {
      sink?.push(segments);
    }
  };

  const append = (samples: readonly H264TrackSample[]) => {
    for (const sample of samples) {
      if (stopped) {
        break;
      }
      if (recordingAnchor && firstPictureTimestamp === undefined) {
        firstPictureTimestamp = sample.unit.timestamp;
      }
      hasVideoSample = true;
      appendSegments(sync ? sync.pushVideo(sample) : muxer.push(sample));
      if (!stopped && metrics) {
        const update = metrics.push(sample);
        if (update) {
          options?.onMetrics?.(update);
        }
      }
    }
  };

  const submit = (unit: H264AccessUnit) => {
    if (stopped || (waitingForIdr && !unit.isIdr)) {
      return;
    }
    let samples: H264TrackSample[];
    try {
      samples = timeline.push(unit);
    } catch (error) {
      if (!(error instanceof H264TimingError)) {
        throw error;
      }
      /* The track has discarded the damaged run. Wait for an IDR
       * without discarding the already appended media or its clock.
       */
      waitingForIdr = true;
      return;
    }
    waitingForIdr = false;
    append(samples);
  };

  const selectAudio = (description: SdpDescription): SdpTrack | undefined => {
    if (!options?.audio || !description.aggregateControlUri) {
      return undefined;
    }
    for (const track of description.tracks) {
      if (track.media !== 'audio') {
        continue;
      }
      for (const entry of track.payloads) {
        let candidate: AacFormat;
        try {
          /* The VAPIX DESCRIBE example omits streamtype. Allow that
           * omission only, while validating the complete AAC-hbr layout.
           */
          candidate = parseAacFormat(entry, { allowMissingStreamType: true });
        } catch {
          continue;
        }
        /* The audio sample entry stores its rate in a 16-bit integer. */
        if (
          candidate.sampleRate > 65535 ||
          !MediaSource.isTypeSupported(`audio/mp4; codecs="${candidate.codec}"`)
        ) {
          continue;
        }
        audioFormat = candidate;
        return track;
      }
    }
    return undefined;
  };

  const finishTracks = () => {
    if (stopped || finishing || !videoEnded || (audioFormat && !audioEnded)) {
      return;
    }
    finishing = true;
    sync?.finish();
    stopSession?.();
    stopSession = undefined;
    armDeadline();
    sink?.finish();
  };

  const finishVideo = () => {
    videoEnded = true;
    /* Goodbye alone does not prove picture completeness.
     * Drain the remaining timing state only when the assembler
     * also observed a valid end-of-stream NAL.
     */
    const tail = assembler?.finish(true);
    assembler = undefined;
    if (tail !== undefined) {
      for (const unit of tail) {
        submit(unit);
      }
      if (!stopped) {
        append(timeline.finish());
      }
    } else {
      timeline.abort();
    }
    if (!stopped && sync && !sync.hasAnchor('video')) {
      throw new Error(
        'RTP H.264 source ended before synchronization anchor was available'
      );
    }
    finishTracks();
  };

  const finishAudio = () => {
    audioEnded = true;
    /* Already emitted AUs are complete. Never flush a partial fragment. */
    audioDepacketizer?.finish();
    audioDepacketizer = undefined;
    audioTimeline?.close();
    audioTimeline = undefined;
    if (sync && !sync.hasAnchor('audio')) {
      if (recoverAudioStartup()) {
        return;
      }
      throw new Error(
        'RTP AAC source ended before synchronization anchor was available'
      );
    }
    finishTracks();
  };

  try {
    video.addEventListener('timeupdate', progress);
    stopSession = startRtspSession(
      urls,
      offset,
      {
        selectTracks: (description) => {
          for (const track of description.tracks) {
            if (track.media !== 'video') {
              continue;
            }
            for (const entry of track.payloads) {
              if (
                entry.encoding !== 'H264' ||
                entry.clockRate !== H264_CLOCK_RATE
              ) {
                continue;
              }
              try {
                format = parseH264Format(entry.formatParameters);
              } catch {
                continue;
              }
              payload = entry;
              videoControlUri = track.controlUri;
              const audioTrack = selectAudio(description);
              return audioTrack ? [track, audioTrack] : [track];
            }
          }
          throw new Error('No supported RTP H.264 video track');
        },
        onTracks: () => {
          if (!payload || !format) {
            throw new Error('Missing RTP H.264 payload description');
          }
          assembler = createH264AccessUnitAssembler(
            payload.payloadType,
            format
          );
          if (audioFormat) {
            audioMetrics = createAacMetrics(audioFormat);
            options?.onAudioMetrics?.(audioMetrics.read);
            audioDepacketizer = createAacDepacketizer(audioFormat);
            audioTimeline = createAacTrackTimeline(audioFormat);
            sync = createAvSync(audioFormat);
          }
          /* Configure the sink for negotiated tracks, not the requested ones. */
          sink = createMp4Sink(video, () => end(!options?.recording), fail, {
            separateTracks: audioFormat !== undefined
          });
          options?.onAudioSelected?.(audioFormat !== undefined);
        },
        /* Neither a live nor a recording stream should stall indefinitely. */
        onPlay: (range, rtpInfo) => {
          if (options?.onRecordingClock && videoControlUri) {
            recordingAnchor = readRecordingAnchor(
              range,
              rtpInfo,
              videoControlUri
            );
          }
          armDeadline();
        },
        onPacket: (track, kind, data) => {
          if (stopped || finishing) {
            return;
          }
          const isAudio = track.description.media === 'audio';
          if (isAudio ? audioEnded : videoEnded) {
            return;
          }
          transport.addBytes(data.byteLength);
          if (kind === 'rtp') {
            const packet = parseRtpPacket(data);
            if (isAudio) {
              if (
                !audioDepacketizer ||
                !audioTimeline ||
                !sync ||
                packet.payloadType !== audioFormat?.payloadType
              ) {
                return;
              }
              transport.packet('audio', packet);
              if (audioSource !== undefined && audioSource !== packet.ssrc) {
                throw new Error('RTP AAC source changed');
              }
              if (audioSource === undefined) {
                sync.bindSource('audio', packet.ssrc);
                audioSource = packet.ssrc;
              }
              for (const unit of audioDepacketizer.push(packet)) {
                if (stopped) {
                  break;
                }
                const sample = audioTimeline.push(unit);
                audioMetrics?.push(unit);
                appendSegments(sync.pushAudio(sample));
              }
            } else {
              if (!assembler || packet.payloadType !== payload?.payloadType) {
                return;
              }
              transport.packet('video', packet);
              if (source !== undefined && source !== packet.ssrc) {
                throw new Error('RTP H.264 source changed');
              }
              if (source === undefined) {
                sync?.bindSource('video', packet.ssrc);
                source = packet.ssrc;
              }
              for (const unit of assembler.push(packet)) {
                submit(unit);
              }
            }
          } else {
            for (const packet of parseRtcpPackets(data)) {
              if (stopped) {
                break;
              }
              if (packet.type === 'senderReport' && sync) {
                appendSegments(
                  sync.pushReport(isAudio ? 'audio' : 'video', packet)
                );
              } else if (packet.type === 'bye') {
                const selectedSource = isAudio ? audioSource : source;
                if (
                  selectedSource !== undefined &&
                  packet.sources.includes(selectedSource)
                ) {
                  if (isAudio) {
                    finishAudio();
                  } else {
                    finishVideo();
                  }
                  break;
                }
              }
            }
          }
        },
        onEnded: fail
      },
      { retryUnavailable: options?.autoRetry === true }
    );
  } catch (error) {
    fail(error);
  }
  return stop;
};

/* A live stream may retry once without optional audio before emitting media.
 * Use a new session and sink, never change the selected tracks midstream.
 */
export const startH264VideoStream = (
  video: HTMLVideoElement,
  urls: {
    readonly url: string;
    readonly websocketUrl: string;
    readonly tokenUrl: string;
  },
  offset: number,
  onEnded: (retry: boolean) => void,
  options?: H264StreamOptions
): (() => void) => {
  let stop = startH264Attempt(
    video,
    urls,
    offset,
    onEnded,
    options,
    options?.audio && !options.recording
      ? () => {
          const url = new URL(urls.url);
          url.searchParams.set('audio', '0');
          stop = startH264Attempt(
            video,
            { ...urls, url: url.href },
            offset,
            onEnded,
            {
              ...options,
              audio: false
            }
          );
        }
      : undefined
  );
  return () => stop();
};
