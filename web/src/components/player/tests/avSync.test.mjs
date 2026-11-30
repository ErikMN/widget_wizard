import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAvSync;
let configuration;
let audioFormat;
let parseAacFormat;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native';
  ({ createAvSync } = await server.ssrLoadModule(base + '/rtsp/avSync.ts'));
  const { parseH264Format } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Format.ts'
  );
  const { createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Configuration.ts'
  );
  configuration = createH264ParameterSetStore(
    parseH264Format(
      'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
    )
  ).resolve(0);
  ({ parseAacFormat } = await server.ssrLoadModule(
    base + '/rtsp/aac/aacFormat.ts'
  ));
  audioFormat = parseAacFormat({
    encoding: 'MPEG4-GENERIC',
    payloadType: 97,
    clockRate: 48000,
    channels: 1,
    formatParameters:
      'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=1188;' +
      'sizelength=13;indexlength=3;indexdeltalength=3'
  });
});
after(async () => server?.close());

const video = (pts = 0, dts = pts, startsRun = true, ssrc = 1) => ({
  unit: {
    configuration,
    ssrc,
    timestamp: (0xfffffff0 + pts) >>> 0,
    isIdr: startsRun,
    discontinuity: startsRun,
    nalUnits: [Uint8Array.of(startsRun ? 0x65 : 0x41, 1)]
  },
  startsRun,
  presentationTimestamp: pts,
  decodeTimestamp: dts,
  compositionOffset: pts - dts,
  duration: 3600
});
const audio = (timestamp = 0n, ssrc = 2) => ({
  unit: {
    ssrc,
    timestamp: (42 + Number(timestamp)) >>> 0,
    duration: 1024,
    discontinuity: timestamp === 0n,
    data: Uint8Array.of(1, 2)
  },
  decodeTimestamp: timestamp
});
const report = (ssrc, timestamp, ntpFraction = 0, ntpSeconds = 100) => ({
  type: 'senderReport',
  ssrc,
  rtpTimestamp: timestamp,
  ntpSeconds,
  ntpFraction,
  packetCount: 1,
  octetCount: 100
});
const sequence = (segment) => new DataView(segment.bytes.buffer).getUint32(20);
const decodeTime = (segment) =>
  new DataView(segment.bytes.buffer).getBigUint64(60);

test('waits for both timed tracks and sender reports and drains in decode order', () => {
  const sync = createAvSync(audioFormat);
  assert.deepEqual(sync.pushAudio(audio()), []);
  assert.deepEqual(sync.pushAudio(audio(1024n)), []);
  assert.deepEqual(sync.pushVideo(video(0, -3600)), []);
  assert.deepEqual(sync.pushVideo(video(3600, 0, false)), []);
  assert.deepEqual(sync.pushReport('audio', report(2, 42, 0x40000000)), []);
  const output = sync.pushReport('video', report(1, 0xfffffff0));
  assert.deepEqual(
    output.map((segment) => segment.track),
    ['video', 'audio', 'video', 'audio', 'audio', 'video']
  );
  assert.deepEqual(
    output.map((segment) => segment.initialization),
    [true, true, false, false, false, false]
  );
  const samples = output.filter((segment) => !segment.initialization);
  assert.deepEqual(samples.map(sequence), [1, 2, 3, 4]);
  assert.deepEqual(samples.map(decodeTime), [0n, 13920n, 14944n, 3600n]);
  assert.deepEqual(sync.pushReport('audio', report(2, 42, 0x80000000)), []);
  const next = sync.pushAudio(audio(2048n));
  assert.equal(next.length, 1);
  assert.equal(sequence(next[0]), 5);
  assert.equal(decodeTime(next[0]), 15968n);
  sync.finish();
});

test('aligns a delayed first emitted video run on the extended timeline', () => {
  const sync = createAvSync(audioFormat);
  assert.deepEqual(sync.pushReport('video', report(1, 0xfffffff0)), []);
  assert.deepEqual(sync.pushReport('audio', report(2, 42, 0x80000000)), []);
  assert.deepEqual(sync.pushVideo(video(90000, 86400)), []);
  const output = sync.pushAudio(audio());
  const samples = output.filter((segment) => !segment.initialization);
  assert.deepEqual(samples.map(decodeTime), [41400n, 0n]);
  assert.equal(samples[0].randomAccessTime, 0.5);
  sync.finish();
});

test('ignores unrelated and unavailable sender reports', () => {
  const sync = createAvSync(audioFormat);
  sync.pushReport('video', report(9, 0xfffffff0));
  sync.pushVideo(video());
  sync.pushAudio(audio());
  sync.pushReport('audio', report(2, 42));
  assert.deepEqual(sync.pushReport('video', report(9, 0xfffffff0)), []);
  assert.deepEqual(sync.pushReport('video', report(1, 0xfffffff0, 0, 0)), []);
  assert.equal(sync.pushReport('video', report(1, 0xfffffff0)).length, 4);
  sync.close();
});

test('rejects source changes before and after synchronization', () => {
  for (const started of [false, true]) {
    const sync = createAvSync(audioFormat);
    sync.pushVideo(video());
    if (started) {
      sync.pushAudio(audio());
      sync.pushReport('video', report(1, 0xfffffff0));
      sync.pushReport('audio', report(2, 42));
    }
    assert.throws(
      () => sync.pushVideo(video(3600, 3600, false, 3)),
      /source change/
    );
    assert.throws(() => sync.pushAudio(audio()), /closed/);
  }
});

test('bounds retained samples by count and bytes and closes on overflow', () => {
  const sync = createAvSync(audioFormat);
  for (let i = 0; i < 511; i++) {
    assert.deepEqual(sync.pushAudio(audio(BigInt(i * 1024))), []);
  }
  assert.throws(() => sync.pushAudio(audio(511n * 1024n)), /storage limits/);
  assert.throws(() => sync.pushVideo(video()), /closed/);

  const large = createAvSync(audioFormat);
  const sample = video();
  sample.unit.nalUnits = [new Uint8Array(32 * 1024 * 1024)];
  assert.throws(() => large.pushVideo(sample), /storage limits/);
  assert.throws(
    () => large.pushReport('video', report(1, 0xfffffff0)),
    /closed/
  );
});

test('rejects incomplete startup on finish and releases pending samples on close', () => {
  const sync = createAvSync(audioFormat);
  sync.pushVideo(video());
  assert.throws(() => sync.finish(), /before startup completed/);
  assert.throws(() => sync.pushAudio(audio()), /closed/);
  sync.close();
  const cancelled = createAvSync(audioFormat);
  cancelled.pushAudio(audio());
  cancelled.close();
  cancelled.close();
  assert.throws(() => cancelled.pushReport('audio', report(2, 42)), /closed/);
  createAvSync(audioFormat).finish();
});

test('closes if startup muxing fails rather than exposing partial output', () => {
  const sync = createAvSync(audioFormat);
  const invalid = video();
  invalid.unit.nalUnits = [];
  sync.pushVideo(invalid);
  sync.pushAudio(audio());
  sync.pushReport('video', report(1, 0xfffffff0));
  assert.throws(
    () => sync.pushReport('audio', report(2, 42)),
    /no coded picture/
  );
  assert.throws(() => sync.pushVideo(video()), /closed/);
});

test('aligns the first emitted video picture even after the extended clock has wrapped', () => {
  const sync = createAvSync(audioFormat);
  const pts = 0x100000000 + 90000;
  const first = video(pts, pts - 3600);
  sync.pushVideo(first);
  sync.pushAudio(audio());
  sync.pushReport('video', report(1, first.unit.timestamp));
  const output = sync.pushReport('audio', report(2, 42, 0x40000000));
  const samples = output.filter((segment) => !segment.initialization);
  assert.deepEqual(samples.map(decodeTime), [0n, 13920n]);
  assert.equal(samples[0].randomAccessTime, 0.04);
  const next = sync.pushVideo(video(pts + 3600, pts, false));
  assert.equal(decodeTime(next[0]), 3600n);
  sync.finish();
});

test('uses the emitted picture rather than an ambiguous earlier RTP zero', () => {
  const sync = createAvSync(audioFormat);
  const pts = 0x80000000;
  const first = video(pts, pts - 3600);
  sync.pushVideo(first);
  sync.pushAudio(audio());
  sync.pushReport('video', report(1, first.unit.timestamp));
  const output = sync.pushReport('audio', report(2, 42));
  const samples = output.filter((segment) => !segment.initialization);
  assert.deepEqual(samples.map(decodeTime), [0n, 1920n]);
  sync.finish();
});

test('counts repeated video initialization segments against the startup output limit', () => {
  const sync = createAvSync(audioFormat);
  for (let i = 0; i < 254; i++) {
    assert.deepEqual(sync.pushVideo(video(i * 3600)), []);
  }
  sync.pushAudio(audio());
  sync.pushAudio(audio(1024n));
  sync.pushAudio(audio(2048n));
  sync.pushReport('video', report(1, 0xfffffff0));
  const output = sync.pushReport('audio', report(2, 42));
  assert.equal(output.length, 512);
  assert.equal(output.filter((segment) => segment.initialization).length, 255);
  sync.finish();

  const overflow = createAvSync(audioFormat);
  for (let i = 0; i < 255; i++) {
    overflow.pushVideo(video(i * 3600));
  }
  assert.throws(() => overflow.pushVideo(video(255 * 3600)), /storage limits/);
  assert.throws(() => overflow.pushAudio(audio()), /closed/);
});

test('rejects an invalid first video RTP timestamp rather than normalizing it', () => {
  const sync = createAvSync(audioFormat);
  const first = video();
  first.unit.timestamp = 0x100000000;
  sync.pushVideo(first);
  sync.pushAudio(audio());
  sync.pushReport('video', report(1, 0xfffffff0));
  assert.throws(() => sync.pushReport('audio', report(2, 42)), /clock value/);
  assert.throws(() => sync.pushVideo(video()), /closed/);
});

test('aligns earlier audio using fractional video clock ticks at 44100 Hz', () => {
  const format = parseAacFormat({
    encoding: 'MPEG4-GENERIC',
    payloadType: 97,
    clockRate: 44100,
    channels: 2,
    formatParameters:
      'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=1210;' +
      'sizelength=13;indexlength=3;indexdeltalength=3'
  });
  const sync = createAvSync(format);
  const first = video(90000);
  sync.pushReport('video', report(1, first.unit.timestamp));
  /* The first audio sample is one audio tick before the report,
   * whose NTP time equals the video presentation time.
   */
  sync.pushReport('audio', report(2, 43));
  sync.pushAudio(audio());
  const output = sync.pushVideo(first);
  const samples = output.filter((segment) => !segment.initialization);
  assert.deepEqual(samples.map(decodeTime), [3n, 0n]);
  assert.equal(samples[0].randomAccessTime, 3 / 90000);
  const next = sync.pushAudio(audio(1024n));
  assert.equal(decodeTime(next[0]), 1024n);
  sync.finish();
});

test('closes on a muxing failure after synchronization', () => {
  const sync = createAvSync(audioFormat);
  sync.pushReport('video', report(1, 0xfffffff0));
  sync.pushReport('audio', report(2, 42));
  sync.pushVideo(video());
  assert.equal(sync.pushAudio(audio()).length, 4);
  const invalid = audio(1024n);
  invalid.unit.data = new Uint8Array(0);
  assert.throws(() => sync.pushAudio(invalid), /Invalid MP4 AAC sample/);
  assert.throws(() => sync.pushVideo(video(3600, 3600, false)), /closed/);
  assert.throws(() => sync.finish(), /closed/);
  sync.close();
});

test('binds RTP sources before the first timed sample and retains matching reports', () => {
  const sync = createAvSync(audioFormat);
  sync.pushReport('video', report(1, 0xfffffff0));
  sync.bindSource('video', 1);
  sync.bindSource('audio', 2);
  sync.pushReport('audio', report(2, 42, 0x40000000));
  sync.pushReport('video', report(9, 0xfffffff0));
  sync.pushReport('audio', report(9, 42));
  assert.equal(sync.hasAnchor('video'), false);
  assert.equal(sync.hasAnchor('audio'), false);
  assert.deepEqual(sync.pushVideo(video()), []);
  assert.equal(sync.hasAnchor('video'), true);
  const output = sync.pushAudio(audio());
  assert.equal(sync.hasAnchor('audio'), true);
  assert.deepEqual(
    output.filter((segment) => !segment.initialization).map(decodeTime),
    [0n, 12000n]
  );
  sync.finish();
});

test('rejects a source change before any timed sample is emitted', () => {
  const sync = createAvSync(audioFormat);
  sync.bindSource('audio', 2);
  assert.throws(() => sync.bindSource('audio', 3), /source change/);
  assert.throws(() => sync.pushAudio(audio()), /closed/);
});
