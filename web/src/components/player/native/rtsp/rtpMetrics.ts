import { createReceiveMetrics } from '../receiveMetrics';
import type { RtpPacket } from './rtp';

/* Count routed RTP and RTCP bytes, excluding WebSocket and TCP framing.
 * Sequence discontinuities are events, not estimates of network packet loss.
 * Retain only the latest source and sequence for each selected media track.
 */
export const createRtpMetrics = (now = () => performance.now()) => {
  const receive = createReceiveMetrics(now);
  const tracks = new Map<
    'video' | 'audio',
    { source: number; sequence: number }
  >();
  let rtpPackets = 0;
  let sequenceGaps = 0;

  const packet = (
    track: 'video' | 'audio',
    value: Pick<RtpPacket, 'ssrc' | 'sequenceNumber'>
  ) => {
    const previous = tracks.get(track);
    if (previous) {
      if (
        previous.source === value.ssrc &&
        ((previous.sequence + 1) & 0xffff) !== value.sequenceNumber
      ) {
        sequenceGaps++;
      }
      previous.source = value.ssrc;
      previous.sequence = value.sequenceNumber;
    } else {
      tracks.set(track, { source: value.ssrc, sequence: value.sequenceNumber });
    }
    rtpPackets++;
  };

  const read = () => ({ ...receive.read(), rtpPackets, sequenceGaps });

  return { addBytes: receive.add, packet, read };
};
