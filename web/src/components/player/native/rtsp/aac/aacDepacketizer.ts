/* Non-interleaved AAC-hbr access units (RFC 3640 sections 3.2 and 3.3.6).
 *
 * Each AU header contains a 13-bit size and a three-bit zero index
 * or index delta. A packet carries complete AUs or one fragment.
 * The marker and declared size must agree before releasing data.
 */
import type { RtpPacket } from '../rtp';
import type { AacFormat } from './aacFormat';

export interface AacAccessUnit {
  readonly timestamp: number;
  readonly ssrc: number;
  readonly data: Uint8Array;
  readonly duration: number;
  readonly discontinuity: boolean;
}

interface Fragment {
  readonly timestamp: number;
  readonly data: Uint8Array;
  written: number;
}

const readPayload = (payload: Uint8Array) => {
  if (payload.length < 5) {
    throw new Error('Truncated AAC RTP payload');
  }
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength
  );
  const bits = view.getUint16(0);
  const start = 2 + bits / 8;
  if (bits === 0 || bits % 16 !== 0 || start >= payload.length) {
    throw new Error('Invalid AAC AU header length');
  }
  const sizes: number[] = [];
  let total = 0;
  for (let offset = 2; offset < start; offset += 2) {
    const header = view.getUint16(offset);
    const size = header >> 3;
    if (!size || (header & 7) !== 0) {
      throw new Error('Invalid or interleaved AAC AU header');
    }
    sizes.push(size);
    total += size;
  }
  const data = payload.subarray(start);
  if (data.length > total || (sizes.length > 1 && data.length !== total)) {
    throw new Error('Invalid AAC AU sizes');
  }
  return { sizes, data };
};

/* One depacketizer per negotiated payload on an ordered transport.
 * A damaged timestamp is discarded in its entirety. Complete AUs
 * after loss can be released with a discontinuity; their durations
 * and RTP timestamps are never stretched to cover missing audio.
 */
export const createAacDepacketizer = (format: AacFormat) => {
  let source: number | undefined;
  let lastSequence: number | undefined;
  let nextTimestamp: number | undefined;
  let blockedTimestamp: number | undefined;
  let fragment: Fragment | undefined;
  let discontinuity = true;
  let closed = false;

  const discard = (timestamp: number) => {
    fragment = undefined;
    blockedTimestamp = timestamp;
    discontinuity = true;
  };

  const push = (packet: RtpPacket): AacAccessUnit[] => {
    if (closed) {
      throw new Error('AAC depacketizer is closed');
    }
    if (packet.payloadType !== format.payloadType) {
      return [];
    }
    const { timestamp, ssrc, sequenceNumber, marker } = packet;
    if (ssrc !== source) {
      source = ssrc;
      lastSequence = undefined;
      nextTimestamp = undefined;
      blockedTimestamp = undefined;
      fragment = undefined;
      discontinuity = true;
    }
    if (lastSequence === sequenceNumber) {
      return [];
    }
    const gap =
      lastSequence !== undefined &&
      sequenceNumber !== ((lastSequence + 1) & 0xffff);
    lastSequence = sequenceNumber;
    if (blockedTimestamp !== timestamp) {
      blockedTimestamp = undefined;
    }
    if (gap || (fragment && fragment.timestamp !== timestamp)) {
      if (fragment?.timestamp === timestamp) {
        discard(timestamp);
      } else {
        fragment = undefined;
        discontinuity = true;
      }
    }
    if (blockedTimestamp === timestamp) {
      return [];
    }
    if (nextTimestamp !== undefined && !fragment) {
      const distance = (timestamp - nextTimestamp) >>> 0;
      if (distance >= 0x80000000) {
        discard(timestamp);
        return [];
      }
      discontinuity ||= distance !== 0;
    }

    try {
      const { sizes, data } = readPayload(packet.payload);
      if (fragment || (sizes.length === 1 && data.length < sizes[0])) {
        if (
          sizes.length !== 1 ||
          (fragment && fragment.data.length !== sizes[0])
        ) {
          throw new Error('Inconsistent AAC fragment size');
        }
        fragment ??= { timestamp, data: new Uint8Array(sizes[0]), written: 0 };
        if (data.length > fragment.data.length - fragment.written) {
          throw new Error('AAC fragment exceeds access unit size');
        }
        fragment.data.set(data, fragment.written);
        fragment.written += data.length;
        const complete = fragment.written === fragment.data.length;
        if (marker !== complete) {
          throw new Error('Inconsistent AAC fragment marker');
        }
        if (!complete) {
          return [];
        }
        const output = [
          {
            timestamp,
            ssrc,
            data: fragment.data,
            duration: format.frameDuration,
            discontinuity
          }
        ];
        fragment = undefined;
        nextTimestamp = (timestamp + format.frameDuration) >>> 0;
        discontinuity = false;
        return output;
      }
      if (!marker) {
        throw new Error('Missing AAC access unit marker');
      }
      const output: AacAccessUnit[] = [];
      let offset = 0;
      for (const size of sizes) {
        const pts = (timestamp + output.length * format.frameDuration) >>> 0;
        output.push({
          timestamp: pts,
          ssrc,
          data: new Uint8Array(data.subarray(offset, offset + size)),
          duration: format.frameDuration,
          discontinuity
        });
        offset += size;
        discontinuity = false;
        nextTimestamp = (pts + format.frameDuration) >>> 0;
      }
      return output;
    } catch {
      discard(timestamp);
      return [];
    }
  };

  const abort = () => {
    closed = true;
    fragment = undefined;
  };

  /* No incomplete AAC fragment is ever emitted at completion. */
  const finish = (): boolean => {
    const complete =
      !closed &&
      !fragment &&
      blockedTimestamp === undefined &&
      (source === undefined || !discontinuity);
    abort();
    return complete;
  };

  return { push, finish, abort };
};
