/* H.264 supplemental enhancement information
 *
 * Read buffering period and picture timing messages (Annex D) using the
 * SPS selected by the access unit's slices. Keep the timing fields needed
 * by the media timeline. Clock timestamps and unrelated messages are not
 * used as RTP or decode timestamps. This is not a full HRD or timecode
 * conformance check.
 */
import type { H264AccessUnit } from './h264AccessUnit';
import { H264BitReader, readSeiRbsp } from './h264Bits';
import type { H264Sps } from './h264ParameterSets';
import type { H264HrdTiming } from './h264Vui';

interface InitialCpbDelay {
  readonly delay: number;
  readonly offset: number;
}

export interface H264BufferingPeriod {
  readonly spsId: number;
  /* Initial delays and offsets are in 90 kHz ticks (Annex D.2.2). */
  readonly nal: readonly InitialCpbDelay[];
  readonly vcl: readonly InitialCpbDelay[];
}

export interface H264PictureTiming {
  /* Removal and output delays are in VUI clock ticks, not RTP ticks. */
  readonly cpbRemovalDelay?: number;
  readonly dpbOutputDelay?: number;
  readonly picStruct?: number;
}

export interface H264TimingSei {
  readonly bufferingPeriod?: H264BufferingPeriod;
  readonly pictureTiming?: H264PictureTiming;
}

const readInitialDelays = (
  reader: H264BitReader,
  hrd: H264HrdTiming | undefined
): InitialCpbDelay[] => {
  const delays: InitialCpbDelay[] = [];
  if (hrd) {
    for (let i = 0; i < hrd.cpbCount; i++) {
      const delay = reader.readBits(hrd.initialCpbRemovalDelayLength);
      const offset = reader.readBits(hrd.initialCpbRemovalDelayLength);
      if (delay === 0) {
        throw new Error('Invalid H.264 initial CPB removal delay');
      }
      delays.push({ delay, offset });
    }
  }
  return delays;
};

const readBufferingPeriod = (
  reader: H264BitReader,
  sps: H264Sps
): H264BufferingPeriod => {
  if (!sps.vui?.nalHrd && !sps.vui?.vclHrd) {
    throw new Error('H.264 buffering period requires HRD parameters');
  }
  const spsId = reader.readUnsigned(31);
  if (spsId !== sps.id) {
    throw new Error('H.264 buffering period refers to a different SPS');
  }
  return {
    spsId,
    nal: readInitialDelays(reader, sps.vui?.nalHrd),
    vcl: readInitialDelays(reader, sps.vui?.vclHrd)
  };
};

/* Table D-1: number of possible clock timestamps for each pic_struct. */
const CLOCK_TIMESTAMPS = [1, 1, 1, 2, 2, 3, 3, 2, 3];

const readClockValue = (
  reader: H264BitReader,
  width: number,
  maximum: number
) => {
  if (reader.readBits(width) > maximum) {
    throw new Error('Invalid H.264 SEI clock timestamp');
  }
};

const skipClockTimestamp = (
  reader: H264BitReader,
  timeOffsetLength: number
) => {
  readClockValue(reader, 2, 2); /* ct_type */
  reader.readFlag(); /* nuit_field_based_flag */
  readClockValue(reader, 5, 6); /* counting_type */
  const full = reader.readFlag();
  reader.readFlag(); /* discontinuity_flag */
  reader.readFlag(); /* cnt_dropped_flag */
  reader.readBits(8); /* n_frames */

  if (full || reader.readFlag()) {
    readClockValue(reader, 6, 59); /* seconds_value */
    if (full || reader.readFlag()) {
      readClockValue(reader, 6, 59); /* minutes_value */
      if (full || reader.readFlag()) {
        readClockValue(reader, 5, 23); /* hours_value */
      }
    }
  }
  reader.readBits(timeOffsetLength); /* time_offset */
};

const readPictureTiming = (
  reader: H264BitReader,
  sps: H264Sps
): H264PictureTiming => {
  const hrd = sps.vui?.nalHrd ?? sps.vui?.vclHrd;
  if (!hrd && !sps.vui?.picStructPresent) {
    throw new Error(
      'H.264 picture timing requires HRD or picture structure signalling'
    );
  }
  const cpbRemovalDelay = hrd
    ? reader.readBits(hrd.cpbRemovalDelayLength)
    : undefined;
  const dpbOutputDelay = hrd
    ? reader.readBits(hrd.dpbOutputDelayLength)
    : undefined;

  let picStruct: number | undefined;
  if (sps.vui?.picStructPresent) {
    picStruct = reader.readBits(4);
    if (picStruct >= CLOCK_TIMESTAMPS.length) {
      throw new Error('Invalid H.264 SEI picture structure');
    }
    for (let i = 0; i < CLOCK_TIMESTAMPS[picStruct]; i++) {
      if (reader.readFlag()) {
        /* Annex D specifies a 24-bit offset when HRD is absent. */
        skipClockTimestamp(reader, hrd?.timeOffsetLength ?? 24);
      }
    }
  }
  return { cpbRemovalDelay, dpbOutputDelay, picStruct };
};

/* Known payload syntax may end with a stop bit and zero alignment bits.
 * Reserved payload extension data is not interpreted by this reader.
 */
const checkPayloadEnd = (reader: H264BitReader) => {
  if (reader.remaining === 0) {
    return;
  }
  if (
    reader.remaining > 7 ||
    !reader.readFlag() ||
    reader.readBits(reader.remaining) !== 0
  ) {
    throw new Error('Invalid or unsupported H.264 SEI payload ending');
  }
};

/* Read all top-level timing messages in an assembled AVC access unit.
 * Unknown message types are skipped using their declared payload sizes.
 * Absence of a message is distinct from a message containing zero delays.
 */
export const readH264TimingSei = (unit: H264AccessUnit): H264TimingSei => {
  const sps = unit.configuration.sps.info;
  let bufferingPeriod: H264BufferingPeriod | undefined;
  let pictureTiming: H264PictureTiming | undefined;
  let firstMessage = true;

  for (const nal of unit.nalUnits) {
    if ((nal[0] & 0x1f) !== 6) {
      continue;
    }
    const rbsp = readSeiRbsp(nal);
    let offset = 0;
    const readHeaderValue = (): number => {
      let value = 0;
      while (offset < rbsp.length) {
        const byte = rbsp[offset++];
        value += byte;
        if (byte !== 255) {
          return value;
        }
      }
      throw new Error('Truncated H.264 SEI message header');
    };

    while (offset < rbsp.length) {
      const type = readHeaderValue();
      const size = readHeaderValue();
      if (size > rbsp.length - offset) {
        throw new Error('Truncated H.264 SEI payload');
      }
      const payload = rbsp.subarray(offset, offset + size);
      offset += size;
      if (type === 0 || type === 1) {
        const reader = new H264BitReader(payload, size * 8);
        if (type === 0) {
          /* H.264 section 7.4.1.2.3 requires this to be the first SEI message. */
          if (!firstMessage) {
            throw new Error('Unexpected H.264 buffering period message order');
          }
          bufferingPeriod = readBufferingPeriod(reader, sps);
        } else {
          if (pictureTiming) {
            throw new Error('Duplicate H.264 picture timing message');
          }
          pictureTiming = readPictureTiming(reader, sps);
        }
        checkPayloadEnd(reader);
      }
      firstMessage = false;
    }
  }
  return { bufferingPeriod, pictureTiming };
};
