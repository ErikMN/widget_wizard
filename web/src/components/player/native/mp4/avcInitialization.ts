/* AVC initialization segment for Media Source Extensions.
 *
 * ISO/IEC 14496-12 defines the movie and track boxes; ISO/IEC 14496-15
 * defines the AVC sample entry and decoder configuration record.
 * See the W3C ISO BMFF byte stream format, section 3.
 * One video track and optional AAC audio, with empty sample tables.
 */
import type { AacFormat } from '../rtsp/aac/aacFormat';
import type { H264Configuration } from '../rtsp/h264/h264Configuration';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';
import { ascii, box, fullBox, joinBytes, u8, u16, u32 } from './mp4Boxes';
import {
  dataInformation,
  emptySampleTable,
  unityMatrix
} from './mp4TrackBoxes';
import { createMp4Initialization } from './mp4Initialization';
import { AAC_TRACK_ID, createAacTrack } from './aacTrack';

export const AVC_TRACK_ID = 1;

export const avcDecoderConfiguration = (configuration: H264Configuration) => {
  const { sps, pps } = configuration;
  const info = sps.info;
  /* Ordinary AVC profiles supported by this sample entry. */
  if (![66, 77, 88, 100, 110, 122, 244].includes(info.profileIdc)) {
    throw new Error('Unsupported MP4 AVC profile');
  }
  if (pps.info.spsId !== info.id || !sps.nal.length || !pps.nal.length) {
    throw new Error('Invalid MP4 AVC parameter sets');
  }
  const parts = [
    u8(
      1,
      info.profileIdc,
      info.profileCompatibility,
      info.levelIdc,
      0xff,
      0xe1
    ),
    u16(sps.nal.length),
    sps.nal,
    u8(1),
    u16(pps.nal.length),
    pps.nal
  ];
  if (![66, 77, 88].includes(info.profileIdc)) {
    const luma = info.bitDepthLuma - 8;
    const chroma = info.bitDepthChroma - 8;
    if (
      info.chromaFormatIdc < 0 ||
      info.chromaFormatIdc > 3 ||
      luma < 0 ||
      luma > 7 ||
      chroma < 0 ||
      chroma > 7
    ) {
      throw new Error('Invalid MP4 AVC chroma format or bit depth');
    }
    /* Reserved bits, chroma format, bit depths and zero SPS extensions. */
    parts.push(u8(0xfc | info.chromaFormatIdc, 0xf8 | luma, 0xf8 | chroma, 0));
  }
  return joinBytes(...parts);
};

export const createAvcInitialization = (
  configuration: H264Configuration,
  audio?: AacFormat
) => {
  const { width, height, codec } = configuration.sps.info;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    width > 65535 ||
    height < 1 ||
    height > 65535
  ) {
    throw new Error('Invalid MP4 AVC dimensions');
  }
  const avcC = box('avcC', avcDecoderConfiguration(configuration));
  const avc1 = box(
    'avc1',
    new Uint8Array(6),
    u16(1),
    new Uint8Array(16),
    u16(width),
    u16(height),
    u32(0x480000),
    u32(0x480000),
    u32(0),
    u16(1),
    new Uint8Array(32),
    u16(24),
    u16(0xffff),
    avcC
  );
  const minf = box(
    'minf',
    fullBox('vmhd', 0, 1, new Uint8Array(8)),
    dataInformation(),
    emptySampleTable(avc1)
  );
  const mdia = box(
    'mdia',
    fullBox(
      'mdhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(H264_CLOCK_RATE),
      u32(0),
      u16(0x55c4),
      u16(0)
    ),
    fullBox(
      'hdlr',
      0,
      0,
      u32(0),
      ascii('vide'),
      new Uint8Array(12),
      ascii('Video'),
      u8(0)
    ),
    minf
  );
  const trak = box(
    'trak',
    fullBox(
      'tkhd',
      0,
      7,
      u32(0),
      u32(0),
      u32(AVC_TRACK_ID),
      u32(0),
      u32(0),
      new Uint8Array(8),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      unityMatrix,
      u32(width * 65536),
      u32(height * 65536)
    ),
    mdia
  );
  const tracks = [{ id: AVC_TRACK_ID, bytes: trak }];
  if (audio) {
    tracks.push({ id: AAC_TRACK_ID, bytes: createAacTrack(audio) });
  }
  const codecs = audio ? `${codec}, ${audio.codec}` : codec;
  return {
    mime: `video/mp4; codecs="${codecs}"`,
    bytes: createMp4Initialization(tracks, 'avc1')
  };
};
