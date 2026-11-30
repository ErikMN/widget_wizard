/* Initial RTCP clock anchor for one selected RTP track. */
import type { RtcpSenderReport } from './rtcp';
import type { RtpClockAnchor } from './rtcpClock';

export const createRtcpTrackClock = (clockRate: number) => {
  if (!Number.isSafeInteger(clockRate) || clockRate <= 0) {
    throw new Error('Invalid RTP clock rate');
  }

  let source: number | undefined;
  let timestamp: number | undefined;
  let report: RtcpSenderReport | undefined;
  let closed = false;

  const bindSource = (ssrc: number) => {
    if (closed) {
      throw new Error('RTCP track clock is closed');
    }
    if (source !== undefined && source !== ssrc) {
      throw new Error('RTP source change requires a new RTCP track clock');
    }
    source = ssrc;
    if (report && report.ssrc !== source) {
      report = undefined;
    }
  };

  /* Use the RTP timestamp of the timed sample chosen for alignment,
   * not necessarily the first packet received from the source.
   */
  const setAnchor = (rtpTimestamp: number) => {
    if (closed || source === undefined) {
      throw new Error('RTCP track clock has no active RTP source');
    }
    if (timestamp !== undefined && timestamp !== rtpTimestamp) {
      throw new Error('RTCP track clock anchor cannot change');
    }
    timestamp = rtpTimestamp;
  };

  const pushReport = (packet: RtcpSenderReport) => {
    if (closed || (packet.ntpSeconds === 0 && packet.ntpFraction === 0)) {
      return;
    }
    /* Before the RTP source is known, retain only the latest candidate.
     * Once bound, keep the first usable matching report for initial
     * synchronization. Subsequent reports must not move that origin.
     */
    if (
      source === undefined ||
      (source === packet.ssrc && report === undefined)
    ) {
      report = { ...packet };
    }
  };

  const getAnchor = (): RtpClockAnchor | undefined => {
    if (
      source === undefined ||
      timestamp === undefined ||
      report === undefined
    ) {
      return undefined;
    }
    return { ssrc: source, timestamp, clockRate, report };
  };

  const close = () => {
    closed = true;
    source = undefined;
    timestamp = undefined;
    report = undefined;
  };

  return { bindSource, setAnchor, pushReport, getAnchor, close };
};
