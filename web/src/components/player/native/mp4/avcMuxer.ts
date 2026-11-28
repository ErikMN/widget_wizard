/* AVC fragment production for one continuous media timeline.
 *
 * The track timeline supplies decode order and run boundaries. Keep one
 * media origin and sequence counter across runs. Emit initialization
 * before the first picture of every run, including decoder restarts
 * without a parameter set change.
 */
import type { H264TrackSample } from '../rtsp/h264/h264TrackTiming';
import type { H264Configuration } from '../rtsp/h264/h264Configuration';
import { createAvcInitialization } from './avcInitialization';
import { createAvcMediaSegment } from './avcMediaSegment';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';

export interface Mp4Segment {
  readonly mime: string;
  readonly initialization: boolean;
  readonly bytes: Uint8Array<ArrayBuffer>;
  /* Media time in seconds, only present for random access pictures. */
  readonly randomAccessTime?: number;
  readonly startsRun?: boolean;
}

export const createAvcMuxer = () => {
  let configuration: H264Configuration | undefined;
  let mime: string | undefined;
  let origin: number | undefined;
  let decodeEnd: number | undefined;
  let sequence = 1;

  const push = (sample: H264TrackSample): Mp4Segment[] => {
    const next = sample.unit.configuration;
    if (!sample.startsRun && (!configuration ||
        next.sps !== configuration.sps || next.pps !== configuration.pps)) {
      throw new Error('MP4 AVC configuration change requires a new run');
    }
    if (sample.startsRun && !sample.unit.isIdr) {
      throw new Error('MP4 AVC run must start with an IDR');
    }
    if (decodeEnd !== undefined &&
        (sample.decodeTimestamp < decodeEnd ||
         (!sample.startsRun && sample.decodeTimestamp !== decodeEnd))) {
      throw new Error('Inconsistent MP4 AVC decode time');
    }
    const nextOrigin = origin ?? Math.min(sample.presentationTimestamp, sample.decodeTimestamp);
    const initialization = sample.startsRun ? createAvcInitialization(next) : undefined;
    const nextMime = initialization?.mime ?? mime;
    if (!nextMime) {
      throw new Error('Missing MP4 AVC initialization');
    }
    const bytes = createAvcMediaSegment(sample, sequence, nextOrigin);
    const output: Mp4Segment[] = [];
    if (initialization) {
      output.push({ ...initialization, initialization: true });
    }
    output.push({
      mime: nextMime,
      initialization: false,
      bytes,
      randomAccessTime: sample.unit.isIdr
        ? (sample.presentationTimestamp - nextOrigin) / H264_CLOCK_RATE : undefined,
      startsRun: sample.startsRun
    });

    /* Update state only after both segments were constructed successfully. */
    origin = nextOrigin;
    configuration = next;
    mime = nextMime;
    decodeEnd = sample.decodeTimestamp + sample.duration;
    sequence++;
    return output;
  };

  return { push, readOrigin: () => origin };
};
