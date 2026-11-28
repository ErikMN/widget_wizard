/* AAC access units are stored without transport headers.
 * Decode and presentation times are identical, in audio clock ticks.
 */
import type { AacAccessUnit } from '../rtsp/aac/aacDepacketizer';
import { AAC_TRACK_ID } from './aacTrack';
import { box } from './mp4Boxes';
import { createSampleFragment } from './mp4SampleFragment';

export const createAacMediaSegment = (
  unit: AacAccessUnit, sequence: number, decodeTime: bigint
) => {
  if ((unit.duration !== 960 && unit.duration !== 1024) ||
      unit.data.length < 1 || unit.data.length > 8191) {
    throw new Error('Invalid MP4 AAC sample');
  }
  return createSampleFragment(AAC_TRACK_ID, sequence, decodeTime,
    unit.duration, 0x02000000, box('mdat', unit.data));
};
