/* H.264 timed media samples, shared by the playback schedules. */
import type { H264AccessUnit } from './h264AccessUnit';

export interface H264TimedSample {
  readonly unit: H264AccessUnit;
  /* All times are in 90 kHz ticks on the presentation clock's timeline. */
  readonly presentationTimestamp: number;
  readonly decodeTimestamp: number;
  /* MP4 decode duration; not necessarily a display interval with HRD. */
  readonly duration: number;
  readonly compositionOffset: number;
}

export interface PendingSample {
  readonly unit: H264AccessUnit;
  readonly presentationTimestamp: number;
}

export const timedSample = (
  sample: PendingSample,
  decodeTimestamp: number,
  duration: number
): H264TimedSample => {
  const compositionOffset = sample.presentationTimestamp - decodeTimestamp;
  /* MP4 trun uses unsigned offsets in version zero and signed offsets
   * in version one. A fragment with a negative offset needs version one.
   */
  if (
    !Number.isSafeInteger(decodeTimestamp) ||
    !Number.isSafeInteger(compositionOffset) ||
    compositionOffset < -0x80000000 ||
    compositionOffset > 0xffffffff ||
    !Number.isInteger(duration) ||
    duration < 1 ||
    duration > 0xffffffff ||
    !Number.isSafeInteger(decodeTimestamp + duration) ||
    !Number.isSafeInteger(sample.presentationTimestamp + duration)
  ) {
    throw new Error('Invalid H.264 sample timing');
  }
  const { unit, presentationTimestamp } = sample;
  return {
    unit,
    presentationTimestamp,
    decodeTimestamp,
    duration,
    compositionOffset
  };
};
