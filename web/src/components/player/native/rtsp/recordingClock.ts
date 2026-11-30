/* RTSP normal play time and RTP-Info (RFC 2326 sections 3.6 and 12.33).
 *
 * The PLAY response relates the returned range start to an RTP
 * timestamp. The first received or decoded picture need not have
 * that timestamp. Keep this mapping separate from MP4 decode timing.
 */
export interface NptRange {
  readonly start: number;
  readonly end?: number;
}

export interface RecordingAnchor {
  readonly range: NptRange;
  readonly rtpTimestamp: number;
}

/* NPT at media time zero, with the range returned by PLAY. */
export interface RecordingClock {
  readonly range: NptRange;
  readonly mediaOrigin: number;
}

const readNpt = (value: string): number | undefined => {
  const seconds = /^\d+(?:\.\d*)?$/.test(value);
  const clock = /^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d*)?)$/.exec(value);
  if (!seconds && !clock) {
    return undefined;
  }
  const time = clock
    ? Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])
    : Number(value);
  return Number.isFinite(time) && time <= Number.MAX_SAFE_INTEGER
    ? time
    : undefined;
};

/* Only numeric NPT ranges are used for recording alignment. Missing,
 * live, unsupported or malformed ranges do not provide an anchor.
 */
export const parseNptRange = (
  value: string | undefined
): NptRange | undefined => {
  const match = /^npt=([^-]+)-([^-]*)$/i.exec(value?.trim() ?? '');
  if (!match) {
    return undefined;
  }
  const start = readNpt(match[1]);
  const end = match[2] ? readNpt(match[2]) : undefined;
  if (
    start === undefined ||
    (match[2] && end === undefined) ||
    (end !== undefined && end < start)
  ) {
    return undefined;
  }
  return end === undefined ? { start } : { start, end };
};

const readUint = (value: string, max: number): number | undefined => {
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= max ? number : undefined;
};

const isRtpTimestamp = (value: number) =>
  Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

/* Compare absolute RTSP URLs with the default port from RFC 2326
 * section 3.2 and case-insensitive host names (RFC 3986 section 3.2.2).
 * Keep the path and query opaque to the client.
 */
const normalizeControlUri = (value: string): string | undefined => {
  if (!/^rtsp:\/\//i.test(value) || /[\s\x00-\x1f\x7f#]/.test(value)) {
    return undefined;
  }
  try {
    const uri = new URL(value);
    if (!uri.hostname || uri.username || uri.password) {
      return undefined;
    }
    uri.hostname = uri.hostname.toLowerCase();
    if (uri.port === '554') {
      uri.port = '';
    }
    return uri.href;
  } catch {
    return undefined;
  }
};

/* Match the negotiated media control URI, not the payload type or
 * the order of entries in the header. Do not guess when the server
 * omitted or duplicated the entry.
 */
export const readRecordingAnchor = (
  rangeHeader: string | undefined,
  rtpInfo: string | undefined,
  controlUri: string
): RecordingAnchor | undefined => {
  const range = parseNptRange(rangeHeader);
  const selectedUri = normalizeControlUri(controlUri);
  if (!range || !rtpInfo || !selectedUri) {
    return undefined;
  }

  let anchor: RecordingAnchor | undefined;
  let matched = false;
  for (const entry of rtpInfo.split(',')) {
    const [url, ...parameters] = entry.trim().split(';');
    const match = /^url=(.+)$/i.exec(url.trim());
    if (!match) {
      return undefined;
    }
    const uri = normalizeControlUri(match[1]);
    if (!uri) {
      return undefined;
    }
    if (uri !== selectedUri) {
      continue;
    }
    if (matched) {
      return undefined;
    }
    matched = true;
    let timestamp: number | undefined;
    let sequence: number | undefined;
    for (const parameter of parameters) {
      const field = /^(seq|rtptime)=(\d+)$/i.exec(parameter.trim());
      if (!field) {
        return undefined;
      }
      if (field[1].toLowerCase() === 'seq') {
        if (sequence !== undefined) {
          return undefined;
        }
        sequence = readUint(field[2], 0xffff);
        if (sequence === undefined) {
          return undefined;
        }
      } else {
        if (timestamp !== undefined) {
          return undefined;
        }
        timestamp = readUint(field[2], 0xffffffff);
        if (timestamp === undefined) {
          return undefined;
        }
      }
    }
    if (timestamp !== undefined) {
      anchor = { range, rtpTimestamp: timestamp };
    }
  }
  return anchor;
};

/* Relate MP4 media time zero to NPT using an actual emitted picture.
 * The caller must ensure the RTP reference is within half a timestamp
 * cycle of that picture during normal forward playback. A negative
 * result is valid when media zero precedes NPT
 * zero, for example because of AVC decode lead.
 */
export const recordingMediaOrigin = (
  anchor: RecordingAnchor,
  pictureTimestamp: number,
  pictureMediaTime: number,
  clockRate: number
): number | undefined => {
  if (
    !isRtpTimestamp(anchor.rtpTimestamp) ||
    !isRtpTimestamp(pictureTimestamp) ||
    !Number.isFinite(anchor.range.start) ||
    anchor.range.start < 0 ||
    anchor.range.start > Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(clockRate) ||
    clockRate <= 0 ||
    !Number.isFinite(pictureMediaTime) ||
    pictureMediaTime < 0
  ) {
    return undefined;
  }
  const delta = (pictureTimestamp - anchor.rtpTimestamp) >>> 0;
  if (delta === 0x80000000) {
    return undefined;
  }
  const ticks = delta > 0x80000000 ? delta - 0x100000000 : delta;
  const origin = anchor.range.start + ticks / clockRate - pictureMediaTime;
  return Number.isFinite(origin) && Math.abs(origin) <= Number.MAX_SAFE_INTEGER
    ? origin
    : undefined;
};
