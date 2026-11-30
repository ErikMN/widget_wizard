/* Shared boxes for the empty fragmented MP4 track descriptions. */
import { box, fullBox, joinBytes, u32 } from './mp4Boxes';

/* Unity transformation matrix: 16.16 and 2.30 fixed-point values. */
export const unityMatrix = joinBytes(
  u32(0x10000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x10000),
  u32(0),
  u32(0),
  u32(0),
  u32(0x40000000)
);

export const emptySampleTable = (sampleEntry: Uint8Array) =>
  box(
    'stbl',
    fullBox('stsd', 0, 0, u32(1), sampleEntry),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0))
  );

export const dataInformation = () =>
  box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));

export const trackExtends = (trackId: number) =>
  fullBox('trex', 0, 0, u32(trackId), u32(1), u32(0), u32(0), u32(0));
