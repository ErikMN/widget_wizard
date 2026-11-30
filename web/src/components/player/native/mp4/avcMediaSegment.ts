/* One AVC sample per fragmented MP4 media segment.
 *
 * ISO/IEC 14496-12 defines moof, tfdt and trun. Use movie-fragment
 * relative addressing as required by the W3C ISO BMFF byte stream format.
 * The avc1 entry stores parameter sets in the initialization segment,
 * not in samples (ISO/IEC 14496-15).
 */
import type { H264TimedSample } from '../rtsp/h264/h264TimedSample';
import { AVC_TRACK_ID } from './avcInitialization';
import { u32 } from './mp4Boxes';
import { createSampleFragment } from './mp4SampleFragment';

export const createAvcMediaSegment = (
  sample: H264TimedSample,
  sequence: number,
  origin: number
) => {
  if (
    !Number.isSafeInteger(origin) ||
    !Number.isSafeInteger(sample.decodeTimestamp) ||
    !Number.isSafeInteger(sample.presentationTimestamp) ||
    !Number.isSafeInteger(sample.decodeTimestamp + sample.duration) ||
    !Number.isSafeInteger(sample.presentationTimestamp + sample.duration) ||
    !Number.isInteger(sample.duration) ||
    sample.duration < 1 ||
    sample.compositionOffset !==
      sample.presentationTimestamp - sample.decodeTimestamp
  ) {
    throw new Error('Invalid MP4 AVC sample timing');
  }
  const decodeTime = BigInt(sample.decodeTimestamp) - BigInt(origin);
  const presentationTime =
    BigInt(sample.presentationTimestamp) - BigInt(origin);
  if (decodeTime < 0n || presentationTime < 0n) {
    throw new Error('MP4 sample precedes the media origin');
  }
  const parts: Uint8Array[] = [];
  let hasSlice = false;
  for (const nal of sample.unit.nalUnits) {
    if (!nal.length || (nal[0] & 0x80) !== 0) {
      throw new Error('Invalid MP4 AVC NAL unit');
    }
    const type = nal[0] & 0x1f;
    if (type === 7 || type === 8) {
      continue;
    }
    if (type === 1 || type === 5) {
      hasSlice = true;
      if ((type === 5) !== sample.unit.isIdr) {
        throw new Error('Inconsistent MP4 AVC random access sample');
      }
    } else if (![6, 9, 10, 11, 12].includes(type)) {
      throw new Error('Unsupported MP4 AVC NAL unit');
    }
    parts.push(u32(nal.length), nal);
  }
  if (!hasSlice) {
    throw new Error('MP4 AVC sample has no coded picture');
  }
  /* sample_depends_on and sample_is_non_sync_sample. */
  const flags = sample.unit.isIdr ? 0x02000000 : 0x01010000;
  return createSampleFragment(
    AVC_TRACK_ID,
    sequence,
    decodeTime,
    sample.duration,
    flags,
    parts,
    sample.compositionOffset
  );
};
