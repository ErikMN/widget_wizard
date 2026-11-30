import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAacTrackTimeline;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createAacTrackTimeline } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/aac/aacTrackTiming.ts'
  ));
});
after(async () => server?.close());

const timeline = (frameDuration = 1024) =>
  createAacTrackTimeline({ frameDuration });
const unit = (timestamp, options = {}) => ({
  timestamp,
  ssrc: 1,
  data: Uint8Array.of(1, 2),
  duration: 1024,
  discontinuity: false,
  ...options
});

test('times complete AAC frames immediately at both negotiated durations', () => {
  for (const duration of [960, 1024]) {
    const track = timeline(duration);
    const first = unit(0, { duration, ssrc: 0, discontinuity: true });
    const second = unit(duration, { duration, ssrc: 0 });
    const sample = track.push(first);
    assert.equal(sample.unit, first);
    assert.equal(sample.decodeTimestamp, 0n);
    assert.deepEqual(track.push(second), {
      unit: second,
      decodeTimestamp: BigInt(duration)
    });
  }
});

test('preserves frame timing and discontinuities across RTP wraparound', () => {
  const track = timeline();
  const first = 0xfffffe00;
  assert.equal(track.push(unit(first)).decodeTimestamp, 0n);
  assert.equal(track.push(unit((first + 1024) >>> 0)).decodeTimestamp, 1024n);
  const afterLoss = unit((first + 4096) >>> 0, { discontinuity: true });
  assert.deepEqual(track.push(afterLoss), {
    unit: afterLoss,
    decodeTimestamp: 4096n
  });
  assert.equal(track.push(unit((first + 5120) >>> 0)).decodeTimestamp, 5120n);
});

test('preserves a discontinuity with no missing audio interval', () => {
  const track = timeline();
  track.push(unit(100));
  const next = unit(1124, { discontinuity: true });
  assert.deepEqual(track.push(next), { unit: next, decodeTimestamp: 1024n });
});

test('extends the timeline beyond one full RTP timestamp cycle', () => {
  const track = timeline();
  let timestamp = 0;
  const interval = 0x70000000;
  track.push(unit(timestamp));
  for (let i = 1; i <= 4; i++) {
    timestamp = (timestamp + interval) >>> 0;
    assert.equal(
      track.push(unit(timestamp, { discontinuity: true })).decodeTimestamp,
      BigInt(i) * BigInt(interval)
    );
  }
});

test('accepts the largest unambiguous forward gap after the previous AU', () => {
  const track = timeline();
  track.push(unit(100));
  const gap = 0x7fffffff;
  const timestamp = (1124 + gap) >>> 0;
  assert.equal(
    track.push(unit(timestamp, { discontinuity: true })).decodeTimestamp,
    1024n + BigInt(gap)
  );
});

test('rejects an unmarked gap and closes the timeline', () => {
  const track = timeline();
  track.push(unit(100));
  assert.throws(
    () => track.push(unit(2148)),
    /Unmarked AAC timing discontinuity/
  );
  assert.throws(() => track.push(unit(1124)), /closed/);
});

test('rejects overlapping and ambiguous timestamps even after a discontinuity', () => {
  for (const timestamp of [100, 1123, (1124 + 0x80000000) >>> 0]) {
    const track = timeline();
    track.push(unit(100));
    assert.throws(
      () => track.push(unit(timestamp, { discontinuity: true })),
      /Overlapping or ambiguous/
    );
    assert.throws(() => track.push(unit(1124)), /closed/);
  }
});

test('requires a new timeline for a different RTP source', () => {
  const track = timeline();
  track.push(unit(100));
  assert.throws(
    () => track.push(unit(1124, { ssrc: 2, discontinuity: true })),
    /source change/
  );
  assert.throws(() => track.push(unit(1124)), /closed/);
  assert.equal(timeline().push(unit(1124, { ssrc: 2 })).decodeTimestamp, 0n);
});

test('rejects invalid negotiated durations, sample durations and RTP clock values', () => {
  for (const duration of [0, 1, 1023, NaN]) {
    assert.throws(() => timeline(duration), /Invalid AAC frame duration/);
  }
  assert.throws(
    () => timeline().push(unit(0, { duration: 960 })),
    /Inconsistent AAC frame duration/
  );
  for (const value of [-1, 0x100000000, 1.5, NaN]) {
    assert.throws(
      () => timeline().push(unit(value)),
      /Invalid AAC RTP clock value/
    );
    assert.throws(
      () => timeline().push(unit(0, { ssrc: value })),
      /Invalid AAC RTP clock value/
    );
  }
});

test('closes an empty or active timeline without emitting samples', () => {
  for (const active of [false, true]) {
    const track = timeline();
    if (active) {
      track.push(unit(100));
    }
    assert.equal(track.close(), undefined);
    track.close();
    assert.throws(() => track.push(unit(1124)), /closed/);
  }
});
