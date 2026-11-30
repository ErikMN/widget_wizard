/* AAC track description for ISO BMFF fragmented movies.
 *
 * ISO/IEC 14496-12 defines the audio track and sample entry.
 * ISO/IEC 14496-14 and ISO/IEC 14496-1 define the mp4a entry and
 * elementary stream descriptors. Preserve AudioSpecificConfig
 * exactly as received in SDP.
 */
import type { AacFormat } from '../rtsp/aac/aacFormat';
import { ascii, box, fullBox, joinBytes, u8, u16, u32 } from './mp4Boxes';
import {
  dataInformation,
  emptySampleTable,
  unityMatrix
} from './mp4TrackBoxes';
import { createMp4Initialization } from './mp4Initialization';

export const AAC_TRACK_ID = 2;

/* The supported AudioSpecificConfig and its enclosing descriptors
 * are shorter than 128 bytes, so one size byte is sufficient.
 */
const descriptor = (tag: number, ...parts: readonly Uint8Array[]) => {
  const data = joinBytes(...parts);
  if (data.length >= 128) {
    throw new Error('MP4 AAC descriptor exceeds supported size');
  }
  return joinBytes(u8(tag, data.length), data);
};

export const createAacTrack = (format: AacFormat) => {
  const { channels, sampleRate, audioSpecificConfig, bitrate } = format;
  if (
    (channels !== 1 && channels !== 2) ||
    !Number.isInteger(sampleRate) ||
    sampleRate < 1 ||
    sampleRate > 65535 ||
    audioSpecificConfig.length < 2 ||
    audioSpecificConfig.length > 8
  ) {
    throw new Error('Unsupported MP4 AAC sample entry');
  }
  /* MPEG-4 Audio object type, audio stream type and reserved bit.
   * Buffer size and maximum bitrate are unknown. Preserve the
   * advertised nominal bitrate when available.
   */
  const decoder = descriptor(
    4,
    u8(0x40, 0x15, 0, 0, 0),
    u32(0),
    u32(bitrate ?? 0),
    descriptor(5, audioSpecificConfig)
  );
  const esds = fullBox(
    'esds',
    0,
    0,
    descriptor(3, u16(AAC_TRACK_ID), u8(0), decoder, descriptor(6, u8(2)))
  );
  const mp4a = box(
    'mp4a',
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(channels),
    u16(16),
    u16(0),
    u16(0),
    u32(sampleRate * 65536),
    esds
  );
  const mdia = box(
    'mdia',
    fullBox(
      'mdhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(sampleRate),
      u32(0),
      u16(0x55c4),
      u16(0)
    ),
    fullBox(
      'hdlr',
      0,
      0,
      u32(0),
      ascii('soun'),
      new Uint8Array(12),
      ascii('Sound'),
      u8(0)
    ),
    box(
      'minf',
      fullBox('smhd', 0, 0, u16(0), u16(0)),
      dataInformation(),
      emptySampleTable(mp4a)
    )
  );
  return box(
    'trak',
    fullBox(
      'tkhd',
      0,
      7,
      u32(0),
      u32(0),
      u32(AAC_TRACK_ID),
      u32(0),
      u32(0),
      new Uint8Array(8),
      u16(0),
      u16(0),
      u16(0x100),
      u16(0),
      unityMatrix,
      u32(0),
      u32(0)
    ),
    mdia
  );
};

/* A dedicated audio SourceBuffer needs its own initialization segment. */
export const createAacInitialization = (format: AacFormat) => ({
  mime: `audio/mp4; codecs="${format.codec}"`,
  bytes: createMp4Initialization([
    { id: AAC_TRACK_ID, bytes: createAacTrack(format) }
  ])
});
