/* A single sample in an ISO BMFF movie fragment.
 *
 * Use movie-fragment relative addressing and 64-bit decode times.
 * Composition offsets are optional and signed when negative.
 */
import { box, fullBox, i32, joinBytes, u32, u64 } from './mp4Boxes';

export const createSampleFragment = (
  trackId: number, sequence: number, decodeTime: bigint,
  duration: number, flags: number, mdat: Uint8Array,
  compositionOffset?: number
) => {
  const version = compositionOffset !== undefined && compositionOffset < 0 ? 1 : 0;
  const offsets = compositionOffset === undefined ? [] :
    [version === 1 ? i32(compositionOffset) : u32(compositionOffset)];
  const fields = 0x000701 | (offsets.length ? 0x000800 : 0);
  const moof = (dataOffset: number) => box('moof',
    fullBox('mfhd', 0, 0, u32(sequence)),
    box('traf',
      fullBox('tfhd', 0, 0x020000, u32(trackId)),
      fullBox('tfdt', 1, 0, u64(decodeTime)),
      fullBox('trun', version, fields, u32(1), i32(dataOffset),
        u32(duration), u32(mdat.length - 8), u32(flags), ...offsets)
    )
  );
  /* The offset is relative to moof, and points past the mdat header. */
  const header = moof(0);
  return joinBytes(moof(header.length + 8), mdat);
};
