/* H.264 track timeline
 *
 * Preserve RTP presentation times across decoding runs of the same
 * source. A new run can have a different decode lead. Shift its decode
 * schedule as a whole if needed to avoid overlap with emitted samples.
 * Never shift presentation times to conceal a sender clock reset.
 */
import type { H264AccessUnit } from './h264AccessUnit';
import { createH264SampleTimeline } from './h264SampleTiming';
import { timedSample, type H264TimedSample } from './h264TimedSample';
import { createH264PresentationClock } from './h264Timing';

export interface H264TrackSample extends H264TimedSample {
  /* Begin a new decoding run with this IDR, even if the assembler was
   * not aware of a timing error in the preceding run.
   */
  readonly startsRun: boolean;
}

/* A malformed or inconsistent picture can be recovered at a later IDR.
 * Unsupported configurations and independent clocks are session errors.
 */
export class H264TimingError extends Error {
  constructor(error: unknown) {
    super(
      error instanceof Error ? error.message : 'H.264 picture timing failed',
      { cause: error }
    );
  }
}

interface TimingRun {
  readonly timeline: ReturnType<typeof createH264SampleTimeline>;
  readonly presentationFloor?: number;
  readonly usesHrd: boolean;
  decodeShift?: bigint;
}

/* One track timeline per session and RTP source. A seek, reconnect or
 * new source requires a new timeline. RTCP synchronization and the
 * choice of a common nonnegative media origin belong to the caller.
 */
export const createH264TrackTimeline = () => {
  const clock = createH264PresentationClock();
  let source: number | undefined;
  let run: TimingRun | undefined;
  let decodeEnd: number | undefined;
  let presentationFloor: number | undefined;
  let closed = false;

  const abortRun = () => {
    run?.timeline.abort();
    run = undefined;
  };

  const abort = () => {
    abortRun();
    closed = true;
  };

  const mapSamples = (
    current: TimingRun,
    samples: readonly H264TimedSample[]
  ): H264TrackSample[] => {
    /* Commit boundaries only after the whole returned batch is valid. */
    let nextDecodeEnd = decodeEnd;
    let nextPresentationFloor = presentationFloor;
    let shift = current.decodeShift;
    const output: H264TrackSample[] = [];
    for (const sample of samples) {
      const startsRun = shift === undefined;
      if (shift === undefined) {
        if (!sample.unit.isIdr) {
          throw new Error('H.264 timing run must start with an IDR');
        }
        shift =
          nextDecodeEnd !== undefined && sample.decodeTimestamp < nextDecodeEnd
            ? BigInt(nextDecodeEnd) - BigInt(sample.decodeTimestamp)
            : 0n;
      }
      if (
        current.presentationFloor !== undefined &&
        sample.presentationTimestamp < current.presentationFloor
      ) {
        throw new Error('H.264 presentation time overlaps a preceding run');
      }
      const timestamp = Number(BigInt(sample.decodeTimestamp) + shift);
      const result = timedSample(sample, timestamp, sample.duration);
      if (
        nextDecodeEnd !== undefined &&
        (timestamp < nextDecodeEnd ||
          (!startsRun && timestamp !== nextDecodeEnd))
      ) {
        throw new Error('Inconsistent H.264 track decode time');
      }
      nextDecodeEnd = timestamp + result.duration;
      /* HRD duration measures the next decode interval, not the
       * display interval. Only its presentation timestamp is known
       * here. Require the following run to start strictly after it.
       */
      const floor =
        result.presentationTimestamp + (current.usesHrd ? 1 : result.duration);
      nextPresentationFloor =
        nextPresentationFloor === undefined
          ? floor
          : Math.max(nextPresentationFloor, floor);
      output.push({ ...result, startsRun });
    }
    current.decodeShift = shift;
    decodeEnd = nextDecodeEnd;
    presentationFloor = nextPresentationFloor;
    return output;
  };

  const push = (unit: H264AccessUnit): H264TrackSample[] => {
    if (closed) {
      throw new Error('H.264 track timeline is closed');
    }
    if (source !== undefined && unit.ssrc !== source) {
      abort();
      throw new Error('H.264 source change requires a new track timeline');
    }
    try {
      source ??= unit.ssrc;
      if (unit.discontinuity) {
        abortRun();
      }
      if (!run) {
        if (!unit.isIdr) {
          throw new Error('H.264 timing run must start with an IDR');
        }
        const vui = unit.configuration.sps.info.vui;
        run = {
          timeline: createH264SampleTimeline(unit.configuration),
          presentationFloor,
          usesHrd: Boolean(vui?.nalHrd || vui?.vclHrd)
        };
      }
      const pts = clock(unit);
      try {
        if (
          run.presentationFloor !== undefined &&
          pts < run.presentationFloor
        ) {
          throw new Error('H.264 presentation time overlaps a preceding run');
        }
        return mapSamples(run, run.timeline.push(unit, pts));
      } catch (error) {
        throw new H264TimingError(error);
      }
    } catch (error) {
      abortRun();
      throw error;
    }
  };

  /* Only finish a clean run. After interruption, discard pending data
   * and wait for another IDR, or abort the entire track timeline.
   */
  const finish = (lastDuration?: number): H264TrackSample[] => {
    if (closed) {
      return [];
    }
    try {
      return run ? mapSamples(run, run.timeline.finish(lastDuration)) : [];
    } finally {
      abort();
    }
  };

  return { push, finish, abortRun, abort };
};
