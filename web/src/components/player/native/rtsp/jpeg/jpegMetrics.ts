import type { StreamMetrics } from '../../types';
import type { JpegFrame } from './jpegFrame';

/* Measure complete reconstructed images over their RTP presentation intervals.
 * The next timestamp supplies the preceding image's duration.
 */
export const createJpegMetrics = (clockRate: number) => {
  let previous:
    { source: number; timestamp: number; bytes: number } | undefined;
  let metrics: StreamMetrics = { encoding: 'JPEG' };
  let ticks = 0;
  let bytes = 0;
  let frames = 0;

  const push = (frame: JpegFrame) => {
    const duration = previous ? (frame.timestamp - previous.timestamp) | 0 : 0;
    if (!previous || previous.source !== frame.ssrc || duration <= 0) {
      metrics = { encoding: 'JPEG' };
      ticks = 0;
      bytes = 0;
      frames = 0;
    } else {
      ticks += duration;
      bytes += previous.bytes;
      frames++;
      if (ticks >= clockRate) {
        const seconds = ticks / clockRate;
        metrics = {
          encoding: 'JPEG',
          frameRate: frames / seconds,
          bitrate: (bytes * 8) / seconds
        };
        ticks = 0;
        bytes = 0;
        frames = 0;
      }
    }
    previous = {
      source: frame.ssrc,
      timestamp: frame.timestamp,
      bytes: frame.data.byteLength
    };
  };

  return { push, read: () => metrics };
};
