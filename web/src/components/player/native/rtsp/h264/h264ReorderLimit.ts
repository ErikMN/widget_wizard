/* H.264 inferred picture reordering limits
 *
 * Annex E.2.1 specifies defaults when max_num_reorder_frames is absent.
 * Use MaxDpbFrames from Annex A for ordinary AVC profiles. Do not infer
 * level limits for extended coding modes that this player does not support.
 */
import type { H264Sps } from './h264ParameterSets';

/* MaxDpbMbs from H.264 Table A-1, indexed by level_idc.
 * Level 1b can also be signalled as level 1.1 with constraint_set3_flag.
 */
const MAX_DPB_MBS = new Map<number, number>([
  [9, 396],
  [10, 396],
  [11, 900],
  [12, 2376],
  [13, 2376],
  [20, 2376],
  [21, 4752],
  [22, 8100],
  [30, 8100],
  [31, 18000],
  [32, 20480],
  [40, 32768],
  [41, 32768],
  [42, 34816],
  [50, 110400],
  [51, 184320],
  [52, 184320],
  [60, 696320],
  [61, 696320],
  [62, 696320]
]);

export const h264ReorderLimit = (sps: H264Sps): number | undefined => {
  const explicit = sps.vui?.maxNumReorderFrames;
  if (explicit !== undefined) {
    return explicit;
  }
  const { profileIdc, profileCompatibility, levelIdc } = sps;
  const constraintSet3 = (profileCompatibility & 0x10) !== 0;
  if (constraintSet3 && [44, 86, 100, 110, 122, 244].includes(profileIdc)) {
    /* Annex E.2.1 also infers zero for max_dec_frame_buffering. */
    if (sps.maxNumRefFrames !== 0) {
      throw new Error('Invalid H.264 inferred decoded picture buffer size');
    }
    return 0;
  }
  if (![44, 66, 77, 88, 100, 110, 122, 244].includes(profileIdc)) {
    return undefined;
  }
  const baseProfile = [66, 77, 88].includes(profileIdc);
  if (levelIdc === 9 && baseProfile) {
    return undefined;
  }
  const level = baseProfile && constraintSet3 && levelIdc === 11 ? 9 : levelIdc;
  const maxDpbMbs = MAX_DPB_MBS.get(level);
  if (maxDpbMbs === undefined) {
    return undefined;
  }
  const frameMbs = (sps.codedWidth / 16) * (sps.codedHeight / 16);
  const maxDpbFrames = Math.min(Math.floor(maxDpbMbs / frameMbs), 16);
  if (maxDpbFrames < 1 || sps.maxNumRefFrames > maxDpbFrames) {
    throw new Error('Invalid H.264 inferred decoded picture buffer size');
  }
  return maxDpbFrames;
};
