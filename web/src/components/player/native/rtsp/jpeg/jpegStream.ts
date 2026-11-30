/* RTP JPEG playback
 *
 * Select the JPEG video track, reconstruct images and present them on a canvas.
 * The session owns the network connection; the renderer owns image decoding
 * and presentation. Report playback only after an image has been drawn.
 */
import type { PlaybackProperties } from '../../types';
import { StreamInterruptedError } from '../../streamError';
import { parseRtpPacket } from '../rtp';
import { createRtpMetrics } from '../rtpMetrics';
import { parseRtcpPackets } from '../rtcp';
import { startRtspSession } from '../rtspSession';
import type { SdpPayload } from '../sdp';
import { createJpegFrameAssembler } from './jpegFrame';
import { createJpegCanvasRenderer } from './jpegCanvas';
import { createJpegMetrics } from './jpegMetrics';

export const startJpegStream = (
  canvas: HTMLCanvasElement,
  urls: {
    readonly url: string;
    readonly websocketUrl: string;
    readonly tokenUrl: string;
  },
  offset: number,
  onPlaying: (properties: PlaybackProperties) => void,
  onEnded: (retry: boolean) => void,
  autoRetry = false
): (() => void) => {
  let stopped = false;
  const transport = createRtpMetrics();
  /* VAPIX identifies recording playback with the recordingid parameter. */
  const live = !new URL(urls.url).searchParams.has('recordingid');
  let width = 0;
  let height = 0;
  let source: number | undefined;
  let payload: SdpPayload | undefined;
  let assemble: ReturnType<typeof createJpegFrameAssembler> | undefined;
  let renderer: ReturnType<typeof createJpegCanvasRenderer> | undefined;
  let metrics: ReturnType<typeof createJpegMetrics> | undefined;
  const readMetrics = () =>
    stopped
      ? {}
      : {
          ...transport.read(),
          ...metrics?.read(),
          ...renderer?.readMetrics()
        };
  let stopSession: (() => void) | undefined;

  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    stopSession?.();
    stopSession = undefined;
    renderer?.stop();
    renderer = undefined;
    assemble = undefined;
    metrics = undefined;
  };

  const end = (retry: boolean) => {
    if (!stopped) {
      stop();
      onEnded(retry);
    }
  };
  const fail = (error: unknown) => {
    if (!stopped) {
      console.error('RTP JPEG playback failed:', error);
      end(live && autoRetry && error instanceof StreamInterruptedError);
    }
  };
  const report = (nextWidth: number, nextHeight: number) => {
    if (!stopped && (width !== nextWidth || height !== nextHeight)) {
      width = nextWidth;
      height = nextHeight;
      onPlaying({ el: canvas, width, height, readMetrics });
    }
  };

  stopSession = startRtspSession(
    urls,
    offset,
    {
      selectTracks: (description) => {
        for (const track of description.tracks) {
          if (track.media !== 'video') {
            continue;
          }
          const jpeg = track.payloads.find(
            (entry) => entry.encoding === 'JPEG' && entry.clockRate === 90000
          );
          if (jpeg) {
            payload = jpeg;
            return [track];
          }
        }
        throw new Error('No supported RTP JPEG video track');
      },
      onTracks: () => {
        if (!payload || !payload.clockRate) {
          throw new Error('Missing RTP JPEG payload description');
        }
        assemble = createJpegFrameAssembler(payload);
        metrics = createJpegMetrics(payload.clockRate);
        renderer = createJpegCanvasRenderer(
          canvas,
          payload.clockRate,
          report,
          fail,
          live
        );
      },
      onPlay: () => renderer?.start(),
      onPacket: (_track, kind, data) => {
        if (stopped || !assemble || !renderer) {
          return;
        }
        transport.addBytes(data.byteLength);
        if (kind === 'rtp') {
          const packet = parseRtpPacket(data);
          if (packet.payloadType !== payload?.payloadType) {
            return;
          }
          transport.packet('video', packet);
          source = packet.ssrc;
          const frame = assemble(packet);
          if (frame) {
            metrics?.push(frame);
            renderer.push(frame);
          }
        } else {
          for (const packet of parseRtcpPackets(data)) {
            if (
              packet.type === 'bye' &&
              source !== undefined &&
              packet.sources.includes(source)
            ) {
              /* Finish presenting the received images before reporting the end. */
              stopSession?.();
              stopSession = undefined;
              assemble = undefined;
              renderer.finish(() => end(live));
              break;
            }
          }
        }
      },
      onEnded: fail
    },
    { retryUnavailable: autoRetry }
  );
  return stop;
};
