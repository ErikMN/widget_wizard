/* Native RTSP AVC video pipeline.
 *
 * Select a supported AVC payload, assemble pictures, construct sample
 * timing and append fragmented MP4 to the browser. The session owns
 * protocol control; the sink owns MediaSource and its append queue.
 * Audio and recording timeline integration remain separate work.
 */
import { createAvcMuxer } from '../../mp4/avcMuxer';
import { createMp4Sink } from '../../mp4/mp4Sink';
import { parseRtpPacket } from '../rtp';
import { parseRtcpPackets } from '../rtcp';
import { startRtspSession } from '../rtspSession';
import type { SdpPayload } from '../sdp';
import { createH264AccessUnitAssembler, type H264AccessUnit } from './h264AccessUnit';
import { parseH264Format, type H264Format } from './h264Format';
import { createH264TrackTimeline, H264TimingError, type H264TrackSample } from './h264TrackTiming';
import { H264_CLOCK_RATE } from './h264Timing';

export const startH264VideoStream = (
  video: HTMLVideoElement,
  urls: { readonly url: string; readonly websocketUrl: string; readonly tokenUrl: string },
  offset: number,
  onEnded: (retry: boolean) => void
): (() => void) => {
  const timeline = createH264TrackTimeline();
  const muxer = createAvcMuxer();
  let payload: SdpPayload | undefined;
  let format: H264Format | undefined;
  let assembler: ReturnType<typeof createH264AccessUnitAssembler> | undefined;
  let sink: ReturnType<typeof createMp4Sink> | undefined;
  let stopSession: (() => void) | undefined;
  let source: number | undefined;
  let stopped = false;
  let finishing = false;
  let waitingForIdr = false;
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
    sink?.stop();
    sink = undefined;
  };

  const end = (retry: boolean) => {
    if (!stopped) {
      stop();
      onEnded(retry);
    }
  };

  const fail = (error: unknown) => {
    if (!stopped) {
      console.error('RTP H.264 playback failed:', error);
      end(false);
    }
  };

  let lastTime = video.currentTime;
  const armDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error('RTP H.264 playback did not advance')), 30000);
  };
  const progress = () => {
    if (video.currentTime > lastTime) {
      lastTime = video.currentTime;
      armDeadline();
    }
  };

  const append = (samples: readonly H264TrackSample[]) => {
    for (const sample of samples) {
      if (stopped) {
        break;
      }
      sink?.push(muxer.push(sample));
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

  try {
    sink = createMp4Sink(video, () => end(true), fail);
    video.addEventListener('timeupdate', progress);
    stopSession = startRtspSession(urls, offset, {
      selectTracks: (description) => {
        for (const track of description.tracks) {
          if (track.media !== 'video') {
            continue;
          }
          for (const entry of track.payloads) {
            if (entry.encoding !== 'H264' || entry.clockRate !== H264_CLOCK_RATE) {
              continue;
            }
            try {
              format = parseH264Format(entry.formatParameters);
            } catch {
              continue;
            }
            payload = entry;
            return [track];
          }
        }
        throw new Error('No supported RTP H.264 video track');
      },
      onTracks: () => {
        if (!payload || !format) {
          throw new Error('Missing RTP H.264 payload description');
        }
        assembler = createH264AccessUnitAssembler(payload.payloadType, format);
      },
      /* Neither a live nor a recording stream should stall indefinitely. */
      onPlay: armDeadline,
      onPacket: (_track, kind, data) => {
        if (stopped || finishing || !assembler) {
          return;
        }
        if (kind === 'rtp') {
          const packet = parseRtpPacket(data);
          if (packet.payloadType !== payload?.payloadType) {
            return;
          }
          if (source !== undefined && source !== packet.ssrc) {
            throw new Error('RTP H.264 source changed');
          }
          source = packet.ssrc;
          for (const unit of assembler.push(packet)) {
            submit(unit);
          }
        } else {
          for (const packet of parseRtcpPackets(data)) {
            if (packet.type === 'bye' && source !== undefined && packet.sources.includes(source)) {
              /* Goodbye alone does not prove picture completeness.
               * Drain the remaining timing state only when the assembler
               * also observed a valid end-of-stream NAL.
               */
              finishing = true;
              const tail = assembler.finish(true);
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
              if (!stopped) {
                stopSession?.();
                stopSession = undefined;
                armDeadline();
                sink?.finish();
              }
              break;
            }
          }
        }
      },
      onEnded: fail
    });
  } catch (error) {
    fail(error);
  }
  return stop;
};
