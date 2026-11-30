/* AAC track timeline
 *
 * RFC 3640 sections 3.2 and 3.3.6 define the timing of AAC-hbr access
 * units. The negotiated duration is also the number of RTP clock ticks
 * per frame. Preserve missing intervals instead of stretching samples.
 */
import type { AacAccessUnit } from './aacDepacketizer';
import type { AacFormat } from './aacFormat';

export interface AacTrackSample {
  readonly unit: AacAccessUnit;
  /* Decode and presentation times are identical, in audio clock ticks. */
  readonly decodeTimestamp: bigint;
}

/* One timeline per session and source, relative to the first accepted AU.
 * The next AU must start less than half an RTP timestamp cycle after the
 * expected end of the previous one, as required by the depacketizer.
 * Modular timestamps cannot establish whether a longer gap or clock
 * reset occurred. A seek or source change requires a new timeline.
 * Synchronization and the common media origin belong to the caller.
 */
export const createAacTrackTimeline = (
  format: Pick<AacFormat, 'frameDuration'>
) => {
  const duration = format.frameDuration;
  if (duration !== 960 && duration !== 1024) {
    throw new Error('Invalid AAC frame duration');
  }

  let source: number | undefined;
  let nextTimestamp: number | undefined;
  let decodeEnd = 0n;
  let closed = false;

  const close = () => {
    closed = true;
  };

  const push = (unit: AacAccessUnit): AacTrackSample => {
    if (closed) {
      throw new Error('AAC track timeline is closed');
    }
    try {
      const { ssrc, timestamp } = unit;
      if (
        !Number.isInteger(ssrc) ||
        ssrc < 0 ||
        ssrc > 0xffffffff ||
        !Number.isInteger(timestamp) ||
        timestamp < 0 ||
        timestamp > 0xffffffff
      ) {
        throw new Error('Invalid AAC RTP clock value');
      }
      if (source !== undefined && source !== ssrc) {
        throw new Error('AAC source change requires a new track timeline');
      }
      if (unit.duration !== duration) {
        throw new Error('Inconsistent AAC frame duration');
      }

      const gap =
        nextTimestamp === undefined ? 0 : (timestamp - nextTimestamp) >>> 0;
      if (gap >= 0x80000000) {
        throw new Error('Overlapping or ambiguous AAC RTP timestamp');
      }
      if (gap !== 0 && !unit.discontinuity) {
        throw new Error('Unmarked AAC timing discontinuity');
      }

      const decodeTimestamp = decodeEnd + BigInt(gap);
      source = ssrc;
      nextTimestamp = (timestamp + duration) >>> 0;
      decodeEnd = decodeTimestamp + BigInt(duration);
      return { unit, decodeTimestamp };
    } catch (error) {
      close();
      throw error;
    }
  };

  /* Complete AUs are timed immediately; there are no samples to drain. */
  return { push, close };
};
