/* H.264 variable-rate playback timing
 *
 * RTP supplies presentation times but not decode times (RFC 6184
 * section 5.1). Use the Annex E.2.1 reordering bound to establish
 * each picture's presentation interval, then assign those durations
 * in decoding order. This is a playback schedule, not sender DTS.
 */
import { MAX_ACCESS_UNIT_BYTES } from './h264Depacketizer';
import {
  timedSample,
  type H264TimedSample,
  type PendingSample
} from './h264TimedSample';

/* A reorder bound limits inversions, not the lifetime of a picture
 * waiting for its next presentation timestamp. Bound the decode queue
 * separately, including small pictures that consume little byte storage.
 */
const MAX_PENDING_PICTURES = 256;

interface PendingPicture extends PendingSample {
  readonly bytes: number;
  duration?: number;
}

/* Owned by the sample timeline, which validates configuration, source
 * and presentation timestamps and discards this state after any error.
 */
export const createH264VariableTimeline = (reorder: number) => {
  const decoding: PendingPicture[] = [];
  const presentation: PendingPicture[] = [];
  let bytes = 0;
  let firstTimestamp: number | undefined;
  let lastFinalized: number | undefined;
  let decodeTimestamp: number | undefined;

  const finalize = () => {
    const first = presentation[0];
    first.duration =
      presentation[1].presentationTimestamp - first.presentationTimestamp;
    lastFinalized = first.presentationTimestamp;
    presentation.shift();
  };

  const emit = (): H264TimedSample[] => {
    const output: H264TimedSample[] = [];
    if (decodeTimestamp === undefined) {
      return output;
    }
    while (true) {
      const picture = decoding[0];
      if (!picture || picture.duration === undefined) {
        break;
      }
      const result = timedSample(picture, decodeTimestamp, picture.duration);
      output.push(result);
      decodeTimestamp += result.duration;
      bytes -= picture.bytes;
      decoding.shift();
    }
    return output;
  };

  const push = (sample: PendingSample): H264TimedSample[] => {
    const pts = sample.presentationTimestamp;
    if (firstTimestamp === undefined) {
      firstTimestamp = pts;
      decodeTimestamp = pts;
    }
    if (
      pts < firstTimestamp ||
      (lastFinalized !== undefined && pts <= lastFinalized)
    ) {
      throw new Error('H.264 picture exceeds the presentation reorder bound');
    }

    /* Earlier decoded pictures that follow this picture in output order
     * must not outnumber max_num_reorder_frames. Finalized timestamps
     * are earlier than this one, so only the sorted queue is relevant.
     */
    let index = 0;
    while (
      index < presentation.length &&
      presentation[index].presentationTimestamp < pts
    ) {
      index++;
    }
    if (presentation[index]?.presentationTimestamp === pts) {
      throw new Error('Duplicate H.264 presentation time');
    }
    if (presentation.length - index > reorder) {
      throw new Error('H.264 picture exceeds the presentation reorder bound');
    }

    const size = sample.unit.nalUnits.reduce(
      (total, nal) => total + nal.length,
      0
    );
    if (
      decoding.length >= MAX_PENDING_PICTURES ||
      bytes + size > MAX_ACCESS_UNIT_BYTES
    ) {
      throw new Error('H.264 variable timing exceeds storage limits');
    }
    const picture = { ...sample, bytes: size };
    decoding.push(picture);
    presentation.splice(index, 0, picture);
    bytes += size;

    /* With reorder plus two timestamps, a future picture cannot precede
     * the second earliest timestamp without exceeding the reorder bound.
     * The first picture's presentation interval is therefore known.
     */
    if (presentation.length > reorder + 1) {
      finalize();
    }
    return emit();
  };

  const clear = () => {
    decoding.length = 0;
    presentation.length = 0;
    bytes = 0;
  };

  /* The caller guarantees a clean end. A duration for the last picture
   * in presentation order is optional. Without it, do not release that
   * picture or any later picture in decoding order.
   */
  const finish = (lastDuration?: number): H264TimedSample[] => {
    try {
      while (presentation.length > 1) {
        finalize();
      }
      if (presentation.length && lastDuration !== undefined) {
        presentation[0].duration = lastDuration;
      }
      return emit();
    } finally {
      clear();
    }
  };

  return { push, finish, clear };
};
