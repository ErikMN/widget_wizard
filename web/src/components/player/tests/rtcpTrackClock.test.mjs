import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createRtcpTrackClock;
let rtcpClockOffset;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp';
  ({ createRtcpTrackClock } = await server.ssrLoadModule(
    base + '/rtcpTrackClock.ts'
  ));
  ({ rtcpClockOffset } = await server.ssrLoadModule(base + '/rtcpClock.ts'));
});
after(async () => server?.close());

const report = (ssrc, rtpTimestamp, ntpSeconds, ntpFraction = 0) => ({
  type: 'senderReport',
  ssrc,
  rtpTimestamp,
  ntpSeconds,
  ntpFraction,
  packetCount: 1,
  octetCount: 100
});

test('retains a sender report received before the RTP source and media anchor', () => {
  const clock = createRtcpTrackClock(90000);
  const early = report(1, 90000, 100);
  clock.pushReport(early);
  assert.equal(clock.getAnchor(), undefined);
  clock.bindSource(1);
  assert.equal(clock.getAnchor(), undefined);
  clock.setAnchor(180000);
  assert.deepEqual(clock.getAnchor(), {
    ssrc: 1,
    timestamp: 180000,
    clockRate: 90000,
    report: early
  });
});

test('waits for a matching usable report after the media anchor', () => {
  const clock = createRtcpTrackClock(48000);
  clock.bindSource(0);
  clock.setAnchor(0);
  clock.pushReport(report(2, 0, 100));
  clock.pushReport(report(0, 0, 0));
  assert.equal(clock.getAnchor(), undefined);
  const matching = report(0, 0, 0, 1);
  clock.pushReport(matching);
  assert.deepEqual(clock.getAnchor(), {
    ssrc: 0,
    timestamp: 0,
    clockRate: 48000,
    report: matching
  });
});

test('discards the unbound candidate if it belongs to another source', () => {
  const clock = createRtcpTrackClock(90000);
  clock.pushReport(report(1, 90000, 100));
  clock.pushReport(report(2, 90000, 101));
  clock.bindSource(1);
  clock.setAnchor(90000);
  assert.equal(clock.getAnchor(), undefined);
  const matching = report(1, 180000, 101);
  clock.pushReport(matching);
  assert.deepEqual(clock.getAnchor()?.report, matching);
});

test('keeps the initial report stable and owns a copy of its fields', () => {
  const clock = createRtcpTrackClock(90000);
  clock.bindSource(1);
  const initial = report(1, 90000, 100);
  clock.pushReport(initial);
  initial.ntpSeconds = 200;
  clock.pushReport(report(1, 180000, 101));
  clock.setAnchor(180000);
  clock.pushReport(report(1, 270000, 102));
  assert.deepEqual(clock.getAnchor()?.report, report(1, 90000, 100));
});

test('does not permit a source or media origin change', () => {
  const clock = createRtcpTrackClock(90000);
  assert.throws(() => clock.setAnchor(0), /no active RTP source/);
  clock.bindSource(1);
  clock.bindSource(1);
  clock.setAnchor(42);
  clock.setAnchor(42);
  assert.throws(() => clock.bindSource(2), /source change/);
  assert.throws(() => clock.setAnchor(43), /anchor cannot change/);
});

test('releases state on close and does not accept a new source', () => {
  const clock = createRtcpTrackClock(90000);
  clock.bindSource(1);
  clock.setAnchor(42);
  clock.pushReport(report(1, 42, 100));
  assert.ok(clock.getAnchor());
  clock.close();
  clock.close();
  clock.pushReport(report(1, 42, 101));
  assert.equal(clock.getAnchor(), undefined);
  assert.throws(() => clock.bindSource(1), /closed/);
  assert.throws(() => clock.setAnchor(42), /no active RTP source/);
  assert.equal(createRtcpTrackClock(90000).getAnchor(), undefined);
});

test('aligns two independently collected anchors across RTP wraparound', () => {
  const video = createRtcpTrackClock(90000);
  const audio = createRtcpTrackClock(48000);
  video.pushReport(report(1, 0xffff0000, 100));
  video.bindSource(1);
  video.setAnchor((0xffff0000 + 90000) >>> 0);
  audio.bindSource(2);
  audio.setAnchor(100000);
  assert.equal(audio.getAnchor(), undefined);
  audio.pushReport(report(2, 100000, 101, 0x80000000));
  assert.equal(rtcpClockOffset(video.getAnchor(), audio.getAnchor()), 24000n);
});

test('rejects invalid negotiated clock rates', () => {
  for (const rate of [0, -1, 1.5, Infinity, NaN]) {
    assert.throws(() => createRtcpTrackClock(rate), /Invalid RTP clock rate/);
  }
});
