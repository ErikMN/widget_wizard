/* Movie initialization shared by the AVC and AAC track descriptions. */
import { ascii, box, fullBox, joinBytes, u16, u32 } from './mp4Boxes';
import { trackExtends, unityMatrix } from './mp4TrackBoxes';

/* Movie timescale is independent of the media timescales. */
const MOVIE_TIMESCALE = 90000;

export const createMp4Initialization = (
  tracks: readonly { readonly id: number; readonly bytes: Uint8Array }[],
  brand?: string
) => {
  const trackIds = tracks.map((track) => track.id);
  const moov = box(
    'moov',
    fullBox(
      'mvhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(MOVIE_TIMESCALE),
      u32(0),
      u32(0x10000),
      u16(0x100),
      new Uint8Array(10),
      unityMatrix,
      new Uint8Array(24),
      u32(Math.max(...trackIds) + 1)
    ),
    ...tracks.map((track) => track.bytes),
    box('mvex', ...trackIds.map(trackExtends))
  );
  const ftyp = box(
    'ftyp',
    ascii('iso6'),
    u32(0),
    ascii('iso6'),
    ...(brand ? [ascii(brand)] : []),
    ascii('mp41')
  );
  return joinBytes(ftyp, moov);
};
