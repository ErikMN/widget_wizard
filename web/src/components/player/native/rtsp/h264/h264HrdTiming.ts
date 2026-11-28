/* H.264 HRD decode timing
 *
 * Annex C relates picture output time to CPB removal time through the
 * DPB output delay. Anchor this interval to the RTP presentation clock.
 * This does not simulate CPB arrival times or low-delay underflow.
 */
import type { H264AccessUnit } from './h264AccessUnit';
import { readH264TimingSei } from './h264Sei';
import { H264_CLOCK_RATE } from './h264Timing';
import type { H264Vui } from './h264Vui';

interface PreviousPicture {
  readonly presentationTimestamp: number;
  readonly removalDelay: bigint;
  readonly outputDelay: bigint;
  readonly bufferingPeriod: boolean;
  readonly decodeTimestamp: number;
}

/* One clock per uninterrupted sample timeline. The first picture anchors
 * the clock even if reception began after a buffering period message.
 * Subsequent removal intervals must fit within one counter cycle.
 * Discard the clock after an error, together with its sample timeline.
 */
export const createH264HrdClock = (vui: H264Vui) => {
  const hrd = vui.nalHrd ?? vui.vclHrd;
  const timing = vui.timing;
  if (!hrd || !timing || vui.lowDelayHrd !== false) {
    throw new Error('Unsupported H.264 HRD timing');
  }
  const numerator = BigInt(timing.numUnitsInTick) * BigInt(H264_CLOCK_RATE);
  const denominator = BigInt(timing.timeScale);
  const modulus = 1n << BigInt(hrd.cpbRemovalDelayLength);
  let previous: PreviousPicture | undefined;
  let clockError = 0n;
  let minClockError = 0n;
  let maxClockError = 0n;

  return (unit: H264AccessUnit, presentationTimestamp: number): number => {
    const { bufferingPeriod, pictureTiming } = readH264TimingSei(unit);
    if (
      pictureTiming?.cpbRemovalDelay === undefined ||
      pictureTiming.dpbOutputDelay === undefined
    ) {
      throw new Error('Missing H.264 HRD picture timing');
    }
    if (vui.picStructPresent && pictureTiming.picStruct !== 0) {
      throw new Error('Unsupported H.264 HRD picture structure');
    }
    const removalDelay = BigInt(pictureTiming.cpbRemovalDelay);
    const outputDelay = BigInt(pictureTiming.dpbOutputDelay);
    if (previous) {
      /* A buffering period takes effect after its own picture. */
      const base = previous.bufferingPeriod ? 0n : previous.removalDelay;
      const ticks = (removalDelay - base + modulus) % modulus;
      const ptsDelta = BigInt(presentationTimestamp) - BigInt(previous.presentationTimestamp);
      const outputDelta = outputDelay - previous.outputDelay;
      const intervalError = ptsDelta * denominator - (ticks + outputDelta) * numerator;
      /* Track the error relative to the first picture. For timestamps
       * quantized on one clock, the entire error range must be narrower
       * than one RTP tick. Checking only adjacent intervals allows drift.
       * Errors are scaled by the VUI clock denominator.
       */
      clockError += intervalError;
      if (clockError < minClockError) {
        minClockError = clockError;
      }
      if (clockError > maxClockError) {
        maxClockError = clockError;
      }
      if (ticks === 0n || maxClockError - minClockError >= denominator) {
        throw new Error('Inconsistent H.264 HRD timing');
      }
    }
    /* Round the delay to the nearest RTP tick, preserving the original PTS. */
    const offset = (outputDelay * numerator + denominator / 2n) / denominator;
    const decodeTimestamp = Number(BigInt(presentationTimestamp) - offset);
    if (
      offset > 0xffffffffn ||
      !Number.isSafeInteger(decodeTimestamp) ||
      (previous && decodeTimestamp <= previous.decodeTimestamp)
    ) {
      throw new Error('Invalid H.264 HRD decode timestamp');
    }
    previous = {
      presentationTimestamp,
      removalDelay,
      outputDelay,
      bufferingPeriod: bufferingPeriod !== undefined,
      decodeTimestamp
    };
    return decodeTimestamp;
  };
};
