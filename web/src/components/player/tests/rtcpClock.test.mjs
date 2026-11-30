import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let rtcpClockOffset;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ rtcpClockOffset } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/rtcpClock.ts'
  ));
});
after(async () => server?.close());

const anchor = (
  ssrc,
  clockRate,
  timestamp,
  rtpTimestamp,
  ntpSeconds,
  ntpFraction = 0
) => ({
  ssrc,
  clockRate,
  timestamp,
  report: {
    type: 'senderReport',
    ssrc,
    rtpTimestamp,
    ntpSeconds,
    ntpFraction,
    packetCount: 1,
    octetCount: 100
  }
});

test('aligns independent video and audio clocks with different report times', () => {
  const video = anchor(1, 90000, 100000, 190000, 100);
  const audio = anchor(2, 48000, 50000, 122000, 101);
  assert.equal(rtcpClockOffset(video, audio), 24000n);
  assert.equal(rtcpClockOffset(audio, video), -45000n);
});

test('preserves fractional NTP time at a large absolute timestamp', () => {
  const video = anchor(1, 90000, 1000, 1000, 0xffffffff, 0x40000000);
  const audio = anchor(2, 48000, 2000, 2000, 0xffffffff, 0x40010000);
  assert.equal(rtcpClockOffset(video, audio), 1n);
  assert.equal(rtcpClockOffset(audio, video), -1n);
});

test('handles forward and backward RTP wraparound', () => {
  const video = anchor(1, 90000, 0x00000020, 0xffffffe0, 100);
  const audio = anchor(2, 45000, 0xffffffe0, 0x00000020, 100);
  assert.equal(rtcpClockOffset(video, audio), -96n);
  assert.equal(rtcpClockOffset(audio, video), 192n);
});

test('handles NTP era wraparound in both directions', () => {
  const video = anchor(1, 90000, 0, 0, 0xffffffff, 0xc0000000);
  const audio = anchor(2, 48000, 0, 0, 0, 0x40000000);
  assert.equal(rtcpClockOffset(video, audio), 24000n);
  assert.equal(rtcpClockOffset(audio, video), -45000n);
});

test('rounds only the final offset, including negative half ticks', () => {
  const video = anchor(1, 90000, 1, 0, 100);
  const early = anchor(2, 45000, 0, 0, 100);
  const late = anchor(2, 45000, 1, 0, 100);
  assert.equal(rtcpClockOffset(video, early), -1n);
  assert.equal(rtcpClockOffset(video, late), 1n);
  assert.equal(
    rtcpClockOffset(video, anchor(2, 45000, 0, 0, 100, 0x00010000)),
    0n
  );
});

test('rejects unrelated sender reports and unavailable NTP time', () => {
  const video = anchor(1, 90000, 0, 0, 100);
  const audio = anchor(2, 48000, 0, 0, 100);
  assert.throws(
    () => rtcpClockOffset(video, { ...audio, ssrc: 3 }),
    /another source/
  );
  assert.throws(
    () => rtcpClockOffset(video, anchor(2, 48000, 0, 0, 0)),
    /no NTP timestamp/
  );
});

test('rejects ambiguous modular differences', () => {
  const video = anchor(1, 90000, 0, 0, 100);
  assert.throws(
    () => rtcpClockOffset(video, anchor(2, 48000, 0x80000000, 0, 100)),
    /Ambiguous RTP/
  );
  assert.throws(
    () => rtcpClockOffset(video, anchor(2, 48000, 0, 0, 0x80000064)),
    /Ambiguous NTP/
  );
});

test('rejects invalid timestamps and clock rates', () => {
  const video = anchor(1, 90000, 0, 0, 100);
  const audio = anchor(2, 48000, 0, 0, 100);
  for (const timestamp of [-1, 0x100000000, 1.5, NaN]) {
    assert.throws(
      () => rtcpClockOffset(video, { ...audio, timestamp }),
      /clock value/
    );
  }
  for (const clockRate of [0, -1, 1.5, Infinity]) {
    assert.throws(
      () => rtcpClockOffset(video, { ...audio, clockRate }),
      /clock rate/
    );
  }
  assert.throws(
    () => rtcpClockOffset(video, anchor(2, 48000, 0, 0, 100, -1)),
    /clock value/
  );
});
