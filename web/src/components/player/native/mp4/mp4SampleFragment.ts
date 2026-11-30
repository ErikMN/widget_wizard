/* A single sample in an ISO BMFF movie fragment.
 *
 * Use movie-fragment relative addressing and 64-bit decode times.
 * Composition offsets are optional and signed when negative.
 */
import { ascii, box, fullBox, i32, joinBytes, u32, u64 } from './mp4Boxes';

export const createSampleFragment = (
  trackId: number,
  sequence: number,
  decodeTime: bigint,
  duration: number,
  flags: number,
  sampleParts: readonly Uint8Array[],
  compositionOffset?: number
) => {
  const sampleSize = sampleParts.reduce(
    (sum, part) => sum + part.byteLength,
    0
  );
  const mdatSize = u32(sampleSize + 8);
  const version =
    compositionOffset !== undefined && compositionOffset < 0 ? 1 : 0;
  const offsets =
    compositionOffset === undefined
      ? []
      : [version === 1 ? i32(compositionOffset) : u32(compositionOffset)];
  const fields = 0x000701 | (offsets.length ? 0x000800 : 0);
  const mfhd = fullBox('mfhd', 0, 0, u32(sequence));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(trackId));
  const tfdt = fullBox('tfdt', 1, 0, u64(decodeTime));
  const trun = fullBox(
    'trun',
    version,
    fields,
    u32(1),
    i32(0),
    u32(duration),
    u32(sampleSize),
    u32(flags),
    ...offsets
  );

  /* Include the moof and traf box headers, then the mdat header. */
  const moofSize =
    8 + mfhd.length + 8 + tfhd.length + tfdt.length + trun.length;
  /* The data offset follows the trun header, flags and sample count. */
  trun.set(i32(moofSize + 8), 16);
  const moof = box('moof', mfhd, box('traf', tfhd, tfdt, trun));
  /* Copy the sample directly into the final fragment. */
  return joinBytes(moof, mdatSize, ascii('mdat'), ...sampleParts);
};
