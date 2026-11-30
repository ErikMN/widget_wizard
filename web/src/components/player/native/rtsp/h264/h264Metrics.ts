/* Measure encoded video in media time, not packet arrival time.
 * The upstream Axis MP4 muxer also accumulates one second of sample
 * durations before publishing the frame rate and bitrate.
 */
import type { H264TrackSample } from './h264TrackTiming';
import { H264_CLOCK_RATE } from './h264Timing';

export interface H264Metrics {
  readonly encoding?: string;
  readonly frameRate?: number;
  readonly bitrate?: number;
  readonly videoProfile?: string;
  readonly videoLevel?: string;
}

/* Report the profile signalled by the active SPS, not the requested profile. */
const profiles: Record<number, string> = {
  66: 'Baseline',
  77: 'Main',
  88: 'Extended',
  100: 'High',
  110: 'High 10',
  122: 'High 4:2:2',
  244: 'High 4:4:4 Predictive'
};

/* Retain counters only. Do not mix measurements across decoding runs. */
export const createH264Metrics = () => {
  let metrics: H264Metrics = {};
  let ticks = 0;
  let bytes = 0;
  let pictures = 0;

  const push = (sample: H264TrackSample): H264Metrics | undefined => {
    let changed = false;
    if (sample.startsRun) {
      ticks = 0;
      bytes = 0;
      pictures = 0;
      const { codec, profileIdc, profileCompatibility, levelIdc } =
        sample.unit.configuration.sps.info;
      const level1b =
        levelIdc === 9 ||
        (levelIdc === 11 &&
          [66, 77, 88].includes(profileIdc) &&
          (profileCompatibility & 0x10) !== 0);
      metrics = {
        encoding: `H.264 (${codec})`,
        videoProfile: profiles[profileIdc] ?? `Profile ${profileIdc}`,
        videoLevel: level1b ? '1b' : (levelIdc / 10).toFixed(1)
      };
      changed = true;
    }

    ticks += sample.duration;
    for (const nal of sample.unit.nalUnits) {
      bytes += nal.byteLength;
    }
    pictures++;
    if (ticks >= H264_CLOCK_RATE) {
      const seconds = ticks / H264_CLOCK_RATE;
      metrics = {
        ...metrics,
        frameRate: pictures / seconds,
        bitrate: (bytes * 8) / seconds
      };
      ticks = 0;
      bytes = 0;
      pictures = 0;
      changed = true;
    }
    return changed ? metrics : undefined;
  };

  return { push };
};
