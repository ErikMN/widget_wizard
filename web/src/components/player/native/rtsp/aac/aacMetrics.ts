import type { StreamMetrics } from '../../types';
import type { AacFormat } from './aacFormat';
import type { AacAccessUnit } from './aacDepacketizer';

/* Measure complete audio access units in media time, excluding RTP headers. */
export const createAacMetrics = (format: AacFormat) => {
  const configuration: StreamMetrics = {
    audioEncoding: format.codec === 'mp4a.40.2' ? 'AAC-LC' : 'AAC Main',
    audioSampleRate: format.sampleRate,
    audioChannels: format.channels
  };
  let metrics = configuration;
  let ticks = 0;
  let bytes = 0;

  const push = (unit: AacAccessUnit) => {
    if (unit.discontinuity) {
      ticks = 0;
      bytes = 0;
      metrics = configuration;
    }
    ticks += unit.duration;
    bytes += unit.data.byteLength;
    if (ticks >= format.sampleRate) {
      metrics = {
        ...configuration,
        audioBitrate: (bytes * 8 * format.sampleRate) / ticks
      };
      ticks = 0;
      bytes = 0;
    }
  };

  return { push, read: () => metrics };
};
