/* RTCP clock synchronization
 *
 * RFC 3550 sections 4, 5.1 and 6.4.1 relate independent RTP clocks
 * through sender reports. Use relative NTP times without converting
 * them to a wall clock or using the arrival time of a packet.
 */
import type { RtcpSenderReport } from './rtcp';

export interface RtpClockAnchor {
  readonly ssrc: number;
  readonly timestamp: number;
  readonly clockRate: number;
  readonly report: RtcpSenderReport;
}

const NTP_SCALE = 0x100000000n;

const unsignedWord = (value: number): bigint => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error('Invalid RTP or NTP clock value');
  }
  return BigInt(value);
};

const readAnchor = (anchor: RtpClockAnchor) => {
  const { report, timestamp, clockRate, ssrc } = anchor;
  if (unsignedWord(ssrc) !== unsignedWord(report.ssrc)) {
    throw new Error('RTCP sender report belongs to another source');
  }
  if (!Number.isSafeInteger(clockRate) || clockRate <= 0) {
    throw new Error('Invalid RTP clock rate');
  }
  const ntp =
    unsignedWord(report.ntpSeconds) * NTP_SCALE +
    unsignedWord(report.ntpFraction);
  if (ntp === 0n) {
    throw new Error('RTCP sender report has no NTP timestamp');
  }
  const rtpDelta = BigInt.asIntN(
    32,
    unsignedWord(timestamp) - unsignedWord(report.rtpTimestamp)
  );
  if (rtpDelta === -0x80000000n) {
    throw new Error('Ambiguous RTP clock difference');
  }
  return { ntp, rtpDelta, rate: BigInt(clockRate) };
};

/* Return the target anchor time relative to the reference anchor, in
 * target clock ticks. Both reports must use the same reference clock.
 * Each RTP anchor must be within half a timestamp cycle of its report.
 * The NTP reports must be less than 68 years apart. The result can be
 * negative; the caller chooses a common nonnegative MP4 media origin.
 * This establishes the initial offset, not ongoing clock drift correction.
 */
export const rtcpClockOffset = (
  reference: RtpClockAnchor,
  target: RtpClockAnchor
): bigint => {
  const first = readAnchor(reference);
  const second = readAnchor(target);
  const ntpDelta = BigInt.asIntN(64, second.ntp - first.ntp);
  if (ntpDelta === -(1n << 63n)) {
    throw new Error('Ambiguous NTP clock difference');
  }

  /* The time difference is the NTP report interval plus the target
   * RTP interval minus the reference RTP interval. Keep the calculation
   * exact until rounding to the nearest target tick, away from zero on ties.
   */
  const denominator = NTP_SCALE * first.rate;
  const numerator =
    ntpDelta * first.rate * second.rate +
    second.rtpDelta * denominator -
    first.rtpDelta * NTP_SCALE * second.rate;
  const half = denominator / 2n;
  return numerator < 0n
    ? -((-numerator + half) / denominator)
    : (numerator + half) / denominator;
};
