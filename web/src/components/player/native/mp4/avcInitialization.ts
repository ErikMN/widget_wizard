/* AVC initialization segment for Media Source Extensions.
 *
 * ISO/IEC 14496-12 defines the movie and track boxes; ISO/IEC 14496-15
 * defines the AVC sample entry and decoder configuration record.
 * See the W3C ISO BMFF byte stream format, section 3.
 * One video track, no samples in the initial sample table.
 */
import type { H264Configuration } from '../rtsp/h264/h264Configuration';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';
import { ascii, box, fullBox, joinBytes, u8, u16, u32 } from './mp4Boxes';

export const AVC_TRACK_ID = 1;

/* Unity transformation matrix: 16.16 and 2.30 fixed-point values. */
const matrix = joinBytes(
  u32(0x10000), u32(0), u32(0),
  u32(0), u32(0x10000), u32(0),
  u32(0), u32(0), u32(0x40000000)
);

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
    u8(1, info.profileIdc, info.profileCompatibility, info.levelIdc, 0xff, 0xe1),
    u16(sps.nal.length), sps.nal, u8(1), u16(pps.nal.length), pps.nal
  ];
  if (![66, 77, 88].includes(info.profileIdc)) {
    const luma = info.bitDepthLuma - 8;
    const chroma = info.bitDepthChroma - 8;
    if (info.chromaFormatIdc < 0 || info.chromaFormatIdc > 3 ||
        luma < 0 || luma > 7 || chroma < 0 || chroma > 7) {
      throw new Error('Invalid MP4 AVC chroma format or bit depth');
    }
    /* Reserved bits, chroma format, bit depths and zero SPS extensions. */
    parts.push(u8(0xfc | info.chromaFormatIdc, 0xf8 | luma, 0xf8 | chroma, 0));
  }
  return joinBytes(...parts);
};

export const createAvcInitialization = (configuration: H264Configuration) => {
  const { width, height, codec } = configuration.sps.info;
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || width > 65535 || height < 1 || height > 65535) {
    throw new Error('Invalid MP4 AVC dimensions');
  }
  const avcC = box('avcC', avcDecoderConfiguration(configuration));
  const avc1 = box('avc1',
    new Uint8Array(6), u16(1), new Uint8Array(16),
    u16(width), u16(height), u32(0x480000), u32(0x480000),
    u32(0), u16(1), new Uint8Array(32), u16(24), u16(0xffff), avcC
  );
  const stbl = box('stbl',
    fullBox('stsd', 0, 0, u32(1), avc1),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0))
  );
  const minf = box('minf',
    fullBox('vmhd', 0, 1, new Uint8Array(8)),
    box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
    stbl
  );
  const mdia = box('mdia',
    fullBox('mdhd', 0, 0, u32(0), u32(0), u32(H264_CLOCK_RATE), u32(0), u16(0x55c4), u16(0)),
    fullBox('hdlr', 0, 0, u32(0), ascii('vide'), new Uint8Array(12), ascii('Video'), u8(0)),
    minf
  );
  const trak = box('trak',
    fullBox('tkhd', 0, 7,
      u32(0), u32(0), u32(AVC_TRACK_ID), u32(0), u32(0),
      new Uint8Array(8), u16(0), u16(0), u16(0), u16(0),
      matrix, u32(width * 65536), u32(height * 65536)
    ),
    mdia
  );
  const moov = box('moov',
    fullBox('mvhd', 0, 0,
      u32(0), u32(0), u32(H264_CLOCK_RATE), u32(0), u32(0x10000),
      u16(0x100), new Uint8Array(10), matrix, new Uint8Array(24), u32(AVC_TRACK_ID + 1)
    ),
    trak,
    box('mvex', fullBox('trex', 0, 0, u32(AVC_TRACK_ID), u32(1), u32(0), u32(0), u32(0)))
  );
  const ftyp = box('ftyp', ascii('iso6'), u32(0), ascii('iso6'), ascii('avc1'), ascii('mp41'));
  return { mime: `video/mp4; codecs="${codec}"`, bytes: joinBytes(ftyp, moov) };
};
