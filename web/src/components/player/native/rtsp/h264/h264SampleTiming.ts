/* H.264 sample timing
 *
 * RTP supplies presentation timestamps. Construct a decode schedule for
 * progressive pictures using HRD timing or the timing fields in Annex E.
 * The schedule is for MP4 playback, not a reconstruction of sender DTS.
 */
import type { H264AccessUnit } from './h264AccessUnit';
import type { H264Configuration } from './h264Configuration';
import { createH264QuantizationCheck, H264_CLOCK_RATE } from './h264Timing';
import { createH264HrdClock } from './h264HrdTiming';
import { h264ReorderLimit } from './h264ReorderLimit';
import { readH264TimingSei } from './h264Sei';
import {
  timedSample,
  type H264TimedSample,
  type PendingSample
} from './h264TimedSample';
import { createH264VariableTimeline } from './h264VariableTiming';

export type { H264TimedSample } from './h264TimedSample';

/* BigInt division truncates towards zero. Negative decode times need floor. */
const floorDivide = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator < 0n) {
    return -((-numerator + denominator - 1n) / denominator);
  }
  return numerator / denominator;
};

/* One timeline per uninterrupted run of pictures with the same configuration.
 * Start with an IDR. Use the extended RTP clock for presentationTimestamp.
 * A rejected sample closes the timeline and discards pending data.
 * On loss, source change or configuration change, create another timeline.
 * Do not extend a pending sample across loss. Each call returns zero
 * or more timed samples in decoding order.
 */
export const createH264SampleTimeline = (configuration: H264Configuration) => {
  const sps = configuration.sps.info;
  const { frameMbsOnly, vui } = sps;
  if (!frameMbsOnly) {
    throw new Error('Unsupported H.264 picture timing');
  }
  const hrdClock =
    vui && (vui.nalHrd || vui.vclHrd) ? createH264HrdClock(vui) : undefined;
  const reorderLimit = h264ReorderLimit(sps);
  /* H.264 section 8.2.1.3: POC type 2 has identical output and decode
   * order even when the decoded picture buffer allows reordering.
   */
  const reorder = sps.picOrderCntType === 2 ? 0 : reorderLimit;
  if (!hrdClock && reorder === undefined) {
    throw new Error('Unsupported H.264 picture timing');
  }

  /* A progressive frame spans two VUI clock ticks at fixed cadence
   * (Annex E, Table E-6). Without that cadence, determine presentation
   * intervals from the RTP clock using bounded lookahead.
   */
  const timing = vui?.timing;
  let fixedTiming:
    | {
        numerator: bigint;
        denominator: bigint;
        checkError: (error: bigint) => boolean;
      }
    | undefined;
  if (!hrdClock && timing?.fixedFrameRate) {
    const numerator =
      BigInt(timing.numUnitsInTick) * BigInt(2 * H264_CLOCK_RATE);
    const denominator = BigInt(timing.timeScale);
    if (numerator >= denominator && denominator > 0n) {
      fixedTiming = {
        numerator,
        denominator,
        checkError: createH264QuantizationCheck(denominator)
      };
    } else if (reorder !== undefined && reorder > 0) {
      throw new Error('Invalid H.264 frame cadence');
    }
  }
  const cadence =
    reorder !== undefined && reorder > 0 ? fixedTiming : undefined;
  /* Non-reordered playback follows RTP even if the declared cadence
   * disagrees. Use that cadence for the last duration only while the
   * received timestamps remain consistent with it.
   */
  let finalCadence = reorder === 0 ? fixedTiming : undefined;
  let presentationIndex = 0n;

  const variable =
    !hrdClock && !cadence && reorder !== undefined && reorder > 0
      ? createH264VariableTimeline(reorder)
      : undefined;

  let source: number | undefined;
  let anchor = 0;
  let pending:
    (PendingSample & { readonly decodeTimestamp: number }) | undefined;
  let decodeIndex = 0n;
  let nextPresentationIndex = 0n;
  const waiting = new Set<bigint>();
  let closed = false;
  const hrdPresentation: number[] = [];
  let hrdPresentationFloor: number | undefined;

  const pushSample = (
    unit: H264AccessUnit,
    presentationTimestamp: number
  ): H264TimedSample[] => {
    if (
      unit.configuration.sps !== configuration.sps ||
      unit.configuration.pps !== configuration.pps ||
      (source !== undefined && (unit.ssrc !== source || unit.discontinuity))
    ) {
      throw new Error('H.264 sample timeline requires a new run');
    }
    if (!Number.isSafeInteger(presentationTimestamp)) {
      throw new Error('Invalid H.264 presentation timestamp');
    }
    if (source === undefined) {
      if (!unit.isIdr) {
        throw new Error('H.264 sample timeline must start with an IDR');
      }
      source = unit.ssrc;
      anchor = presentationTimestamp;
    }
    /* Annex D.2.3 requires picture timing in every access unit when
     * pic_struct is signalled. Only the single progressive frame is
     * supported here. The HRD clock checks its own picture timing.
     */
    if (!hrdClock && vui?.picStructPresent) {
      const { pictureTiming } = readH264TimingSei(unit);
      if (pictureTiming?.picStruct === undefined) {
        throw new Error('Missing H.264 picture structure');
      }
      if (pictureTiming.picStruct !== 0) {
        throw new Error('Unsupported H.264 picture structure');
      }
    }
    const sample = { unit, presentationTimestamp };
    if (variable) {
      return variable.push(sample);
    }

    if (!cadence) {
      /* A known output order also applies when HRD supplies decode times. */
      if (
        reorder === 0 &&
        pending &&
        presentationTimestamp <= pending.presentationTimestamp
      ) {
        throw new Error(
          'Invalid H.264 sample timing: non-increasing presentation timestamp'
        );
      }
      /* HRD timing does not override the SPS output order restriction.
       * Retain the largest timestamps up to the reordering limit.
       * A later picture cannot precede the greatest removed timestamp.
       */
      if (hrdClock && reorder !== undefined && reorder > 0) {
        let index = 0;
        while (
          index < hrdPresentation.length &&
          hrdPresentation[index] < presentationTimestamp
        ) {
          index++;
        }
        if (
          (hrdPresentationFloor !== undefined &&
            presentationTimestamp < hrdPresentationFloor) ||
          hrdPresentation.length - index > reorder
        ) {
          throw new Error('H.264 picture exceeds the declared reorder bound');
        }
        hrdPresentation.splice(index, 0, presentationTimestamp);
        if (hrdPresentation.length > reorder) {
          hrdPresentationFloor = hrdPresentation.shift();
        }
      }
      /* HRD supplies a decode time; without reordering it equals PTS.
       * In either case the next decode time determines sample duration.
       */
      const decodeTimestamp = hrdClock
        ? hrdClock(unit, presentationTimestamp)
        : presentationTimestamp;
      const result =
        pending &&
        timedSample(
          pending,
          pending.decodeTimestamp,
          decodeTimestamp - pending.decodeTimestamp
        );
      if (finalCadence) {
        const { numerator, denominator, checkError } = finalCadence;
        const relative = BigInt(presentationTimestamp) - BigInt(anchor);
        if (
          !checkError(relative * denominator - presentationIndex * numerator)
        ) {
          finalCadence = undefined;
        }
        presentationIndex++;
      }
      pending = { ...sample, decodeTimestamp };
      return result ? [result] : [];
    }

    /* The fixed cadence path requires a known reordering bound. */
    if (reorder === undefined) {
      throw new Error('Missing H.264 reordering bound');
    }
    const { numerator, denominator } = cadence;
    const relative = BigInt(presentationTimestamp) - BigInt(anchor);
    if (relative < 0n) {
      throw new Error('H.264 presentation time precedes the IDR');
    }
    const scaled = relative * denominator;
    const index = (scaled + numerator / 2n) / numerator;
    const difference = scaled - index * numerator;
    if (!cadence.checkError(difference)) {
      throw new Error('H.264 presentation time does not match fixed cadence');
    }
    if (index < nextPresentationIndex || waiting.has(index)) {
      throw new Error('Duplicate H.264 presentation time');
    }
    if (index > nextPresentationIndex && waiting.size >= reorder) {
      throw new Error('H.264 picture exceeds the declared reorder bound');
    }

    /* Schedule decode ahead of presentation by the declared reorder bound.
     * Round each boundary, not each duration, to avoid accumulating error.
     */
    const decodeOffset = decodeIndex - BigInt(reorder);
    const start = floorDivide(decodeOffset * numerator, denominator);
    const end = floorDivide((decodeOffset + 1n) * numerator, denominator);
    const result = timedSample(
      sample,
      Number(BigInt(anchor) + start),
      Number(end - start)
    );
    if (result.compositionOffset < 0) {
      throw new Error('H.264 picture exceeds the declared reorder bound');
    }

    waiting.add(index);
    while (waiting.delete(nextPresentationIndex)) {
      nextPresentationIndex++;
    }
    decodeIndex++;
    return [result];
  };

  const close = () => {
    closed = true;
    pending = undefined;
    waiting.clear();
    hrdPresentation.length = 0;
    variable?.clear();
  };

  const push = (
    unit: H264AccessUnit,
    presentationTimestamp: number
  ): H264TimedSample[] => {
    if (closed) {
      throw new Error('H.264 sample timeline is closed');
    }
    try {
      return pushSample(unit, presentationTimestamp);
    } catch (error) {
      close();
      throw error;
    }
  };

  /* Only call at a clean end. Use the supplied final duration or a
   * consistent declared cadence for non-reordered pictures without HRD.
   * An untimed pending sample is omitted. Abort an interrupted run.
   */
  const finish = (lastDuration?: number): H264TimedSample[] => {
    if (closed) {
      return [];
    }
    try {
      if (variable) {
        return variable.finish(lastDuration);
      }
      if (cadence && waiting.size !== 0) {
        throw new Error('Incomplete H.264 presentation sequence');
      }
      if (pending) {
        let duration = lastDuration;
        if (duration === undefined && finalCadence) {
          const { numerator, denominator } = finalCadence;
          /* Quantize one declared frame interval to the nearest RTP tick. */
          const rounded = Number((numerator + denominator / 2n) / denominator);
          if (
            Number.isInteger(rounded) &&
            rounded > 0 &&
            rounded <= 0xffffffff
          ) {
            duration = rounded;
          }
        }
        if (duration !== undefined) {
          return [timedSample(pending, pending.decodeTimestamp, duration)];
        }
      }
      return [];
    } finally {
      close();
    }
  };

  return { push, finish, abort: close };
};
