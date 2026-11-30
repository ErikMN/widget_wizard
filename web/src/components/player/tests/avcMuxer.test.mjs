import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAvcMuxer;
let createMp4MediaOrigin;
let rtcpClockOffset;
let audioFormat;
let configuration;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native';
  ({ createAvcMuxer } = await server.ssrLoadModule(base + '/mp4/avcMuxer.ts'));
  ({ createMp4MediaOrigin } = await server.ssrLoadModule(
    base + '/mp4/mp4MediaOrigin.ts'
  ));
  ({ rtcpClockOffset } = await server.ssrLoadModule(
    base + '/rtsp/rtcpClock.ts'
  ));
  const { parseAacFormat } = await server.ssrLoadModule(
    base + '/rtsp/aac/aacFormat.ts'
  );
  audioFormat = () =>
    parseAacFormat({
      encoding: 'MPEG4-GENERIC',
      payloadType: 97,
      clockRate: 48000,
      channels: 1,
      formatParameters:
        'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=1188;' +
        'sizelength=13;indexlength=3;indexdeltalength=3'
    });
  const { parseH264Format } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Format.ts'
  );
  const { createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Configuration.ts'
  );
  configuration = (
    parameterSets = 'Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
  ) =>
    createH264ParameterSetStore(
      parseH264Format('sprop-parameter-sets=' + parameterSets)
    ).resolve(0);
});
after(async () => server?.close());

const picture = (config, pts, dts, startsRun = false) => ({
  unit: {
    configuration: config,
    isIdr: startsRun,
    nalUnits: [Uint8Array.of(startsRun ? 0x65 : 0x41, 1)]
  },
  startsRun,
  presentationTimestamp: pts,
  decodeTimestamp: dts,
  compositionOffset: pts - dts,
  duration: 3600
});
const sequence = (segment) => new DataView(segment.bytes.buffer).getUint32(20);

test('maintains one origin and sequence across configuration changes and gaps', () => {
  const a = configuration();
  const b = configuration();
  const muxer = createAvcMuxer();
  const first = muxer.push(picture(a, 0, -3600, true));
  assert.deepEqual(
    first.map((s) => s.initialization),
    [true, false]
  );
  assert.equal(muxer.readOrigin(), -3600);
  assert.equal(sequence(first[1]), 1);
  assert.equal(first[1].randomAccessTime, 0.04);
  assert.equal(first[1].startsRun, true);
  const second = muxer.push(picture(a, 3600, 0));
  assert.equal(second.length, 1);
  assert.equal(sequence(second[0]), 2);
  assert.equal(second[0].randomAccessTime, undefined);
  assert.equal(second[0].startsRun, false);
  const restart = muxer.push(picture(b, 18000, 18000, true));
  assert.deepEqual(
    restart.map((s) => s.initialization),
    [true, false]
  );
  assert.equal(sequence(restart[1]), 3);
  assert.equal(restart[1].randomAccessTime, 0.24);
  assert.equal(restart[1].startsRun, true);
  assert.equal(muxer.readOrigin(), -3600);
  const view = new DataView(restart[1].bytes.buffer);
  assert.equal(view.getBigUint64(60), 21600n);
});

test('requires initialization and commits no state on invalid samples', () => {
  const a = configuration();
  const b = configuration();
  const muxer = createAvcMuxer();
  assert.throws(() => muxer.push(picture(a, 0, 0)), /new run/);
  assert.equal(muxer.readOrigin(), undefined);
  muxer.push(picture(a, 0, 0, true));
  assert.throws(() => muxer.push(picture(b, 3600, 3600)), /new run/);
  assert.throws(() => muxer.push(picture(a, 1000, 1000, true)), /decode time/);
  assert.throws(() => muxer.push(picture(a, 7200, 7200)), /decode time/);
  const [next] = muxer.push(picture(a, 3600, 3600));
  assert.equal(sequence(next), 2);
});

const audioSample = (
  decodeTimestamp,
  discontinuity = false,
  duration = 1024
) => ({
  decodeTimestamp,
  unit: {
    timestamp: 0,
    ssrc: 2,
    duration,
    discontinuity,
    data: Uint8Array.of(1, 2)
  }
});
const trackId = (segment) => new DataView(segment.bytes.buffer).getUint32(44);
const decodeTime = (segment) =>
  new DataView(segment.bytes.buffer).getBigUint64(60);

test('chooses a nonnegative common media timeline with either track first', () => {
  const video = picture(configuration(), 0, -3600, true);
  const audio = audioSample(0n);
  assert.deepEqual(createMp4MediaOrigin(video, audio, 48000, 2400n), {
    video: -3600,
    audio: -4320n
  });
  assert.deepEqual(createMp4MediaOrigin(video, audio, 48000, -4800n), {
    video: -9000,
    audio: 0n
  });
  assert.deepEqual(
    createMp4MediaOrigin(video, audioSample(4800n), 48000, -4800n),
    { video: -3600, audio: 2880n }
  );
});

test('rounds negative origin conversions down in either timescale', () => {
  const config = configuration();
  assert.deepEqual(
    createMp4MediaOrigin(
      picture(config, 0, -1, true),
      audioSample(0n),
      44100,
      0n
    ),
    { video: -1, audio: -1n }
  );
  assert.deepEqual(
    createMp4MediaOrigin(
      picture(config, 0, 0, true),
      audioSample(0n),
      44100,
      -1n
    ),
    { video: -3, audio: 0n }
  );
  assert.deepEqual(
    createMp4MediaOrigin(
      picture(config, 1, 1, true),
      audioSample(1n),
      44100,
      0n
    ),
    { video: 1, audio: 0n }
  );
});

test('rejects invalid or unrepresentable media origins', () => {
  const video = picture(configuration(), 0, 0, true);
  for (const rate of [0, -1, 1.5, Infinity]) {
    assert.throws(
      () => createMp4MediaOrigin(video, audioSample(0n), rate, 0n),
      /origin timing/
    );
  }
  assert.throws(
    () => createMp4MediaOrigin(video, audioSample(-1n), 48000, 0n),
    /origin timing/
  );
  assert.throws(
    () =>
      createMp4MediaOrigin(
        { ...video, decodeTimestamp: NaN },
        audioSample(0n),
        48000,
        0n
      ),
    /origin timing/
  );
  assert.throws(
    () => createMp4MediaOrigin(video, audioSample(0n), 48000, -(1n << 60n)),
    /integer range/
  );
});

test('muxes AVC and AAC using one origin and sequence across video restarts', () => {
  const a = configuration();
  const b = configuration();
  const format = audioFormat();
  const video = picture(a, 0, -3600, true);
  const audio = audioSample(0n, true);
  const origin = createMp4MediaOrigin(video, audio, format.sampleRate, -4800n);
  const muxer = createAvcMuxer({ format, origin });
  assert.throws(() => muxer.pushAudio(audio), /initialization/);
  const first = muxer.push(video);
  assert.equal(
    first[0].mime,
    'video/mp4; codecs="' + a.sps.info.codec + ', mp4a.40.2"'
  );
  assert.equal(first[1].randomAccessTime, 0.1);
  assert.equal(trackId(first[1]), 1);
  assert.equal(decodeTime(first[1]), 5400n);
  const [sound] = muxer.pushAudio(audio);
  assert.equal(sound.mime, first[0].mime);
  assert.equal(trackId(sound), 2);
  assert.equal(sequence(sound), 2);
  assert.equal(decodeTime(sound), 0n);
  assert.equal(sound.randomAccessTime, undefined);
  assert.equal(sound.startsRun, undefined);
  const restart = muxer.push(picture(b, 18000, 18000, true));
  assert.equal(restart[0].initialization, true);
  assert.equal(restart[0].mime, first[0].mime);
  assert.equal(sequence(restart[1]), 3);
  assert.equal(decodeTime(restart[1]), 27000n);
  const [next] = muxer.pushAudio(audioSample(2048n, true));
  assert.equal(sequence(next), 4);
  assert.equal(decodeTime(next), 2048n);
  assert.equal(muxer.readOrigin(), -9000);
});

test('rejects invalid audio timing without consuming a fragment sequence', () => {
  const video = picture(configuration(), 0, 0, true);
  const format = audioFormat();
  const muxer = createAvcMuxer({ format, origin: { video: 0, audio: 0n } });
  muxer.push(video);
  muxer.pushAudio(audioSample(0n, true));
  assert.throws(() => muxer.pushAudio(audioSample(512n, true)), /decode time/);
  assert.throws(() => muxer.pushAudio(audioSample(2048n)), /decode time/);
  assert.throws(
    () => muxer.pushAudio(audioSample(1024n, false, 960)),
    /decode time/
  );
  const invalid = audioSample(1024n);
  invalid.unit.data = new Uint8Array(0);
  assert.throws(() => muxer.pushAudio(invalid), /Invalid MP4 AAC sample/);
  const [next] = muxer.pushAudio(audioSample(1024n));
  assert.equal(sequence(next), 3);
  assert.equal(decodeTime(next), 1024n);
  const videoOnly = createAvcMuxer();
  videoOnly.push(video);
  assert.throws(() => videoOnly.pushAudio(audioSample(0n)), /initialization/);
});

test('keeps negotiated audio settings and origin stable across initialization segments', () => {
  const config = configuration();
  const format = audioFormat();
  const origin = { video: -3600, audio: -1920n };
  const muxer = createAvcMuxer({ format, origin });
  const first = muxer.push(picture(config, 0, -3600, true));
  const [sound] = muxer.pushAudio(audioSample(0n, true));
  assert.equal(decodeTime(sound), 1920n);

  origin.video = 0;
  origin.audio = 0n;
  format.frameDuration = 960;
  format.audioSpecificConfig.fill(0);
  const restart = muxer.push(picture(config, 7200, 7200, true));
  assert.deepEqual(restart[0].bytes, first[0].bytes);
  assert.equal(decodeTime(restart[1]), 10800n);
  const [next] = muxer.pushAudio(audioSample(1024n));
  assert.equal(decodeTime(next), 2944n);
});

test('rejects audio before the origin or beyond the 64-bit media interval', () => {
  const video = picture(configuration(), 0, 0, true);
  const muxer = createAvcMuxer({
    format: audioFormat(),
    origin: { video: 0, audio: 1024n }
  });
  muxer.push(video);
  assert.throws(
    () => muxer.pushAudio(audioSample(0n)),
    /media timeline bounds/
  );
  assert.throws(
    () => muxer.pushAudio(audioSample(1n << 64n)),
    /media timeline bounds/
  );
  const [valid] = muxer.pushAudio(audioSample(1024n));
  assert.equal(sequence(valid), 2);
  assert.equal(decodeTime(valid), 0n);
});

test('preserves RTCP alignment and signed AVC composition offsets in emitted fragments', () => {
  const anchor = (ssrc, clockRate, timestamp, ntpFraction) => ({
    ssrc,
    clockRate,
    timestamp,
    report: {
      type: 'senderReport',
      ssrc,
      rtpTimestamp: timestamp,
      ntpSeconds: 100,
      ntpFraction,
      packetCount: 1,
      octetCount: 10
    }
  });
  const offset = rtcpClockOffset(
    anchor(1, 90000, 0xfffffff0, 0x40000000),
    anchor(2, 48000, 42, 0x80000000)
  );
  assert.equal(offset, 12000n);

  const config = configuration();
  const video = picture(config, 0, -3600, true);
  const audio = audioSample(0n, true);
  const format = audioFormat();
  const origin = createMp4MediaOrigin(video, audio, format.sampleRate, offset);
  const muxer = createAvcMuxer({ format, origin });
  const first = muxer.push(video);
  const [sound] = muxer.pushAudio(audio);
  assert.equal(decodeTime(first[1]), 0n);
  assert.equal(first[1].randomAccessTime, 0.04);
  assert.equal(decodeTime(sound), 13920n);
  const [next] = muxer.push(picture(config, 7200, 0));
  assert.equal(decodeTime(next), 3600n);
  const [reordered] = muxer.push(picture(config, 1800, 3600));
  const bytes = new DataView(reordered.bytes.buffer);
  assert.equal(decodeTime(reordered), 7200n);
  assert.equal(bytes.getUint8(76), 1);
  assert.equal(bytes.getInt32(100), -1800);
});

test('emits independent initialization segments and media MIME types for separate buffers', () => {
  const config = configuration();
  const format = audioFormat();
  const origin = { video: -3600, audio: -1920n };
  const muxer = createAvcMuxer({ format, origin, separateTracks: true });
  assert.throws(() => muxer.pushAudio(audioSample(0n)), /initialization/);
  const first = muxer.push(picture(config, 0, -3600, true));
  assert.deepEqual(
    first.map((s) => s.initialization),
    [true, true, false]
  );
  const videoMime = 'video/mp4; codecs="' + config.sps.info.codec + '"';
  const audioMime = 'audio/mp4; codecs="mp4a.40.2"';
  assert.deepEqual(
    first.map((s) => s.mime),
    [videoMime, audioMime, videoMime]
  );
  assert.deepEqual(
    first.map((s) => s.track),
    ['video', 'audio', 'video']
  );

  const children = (data) => {
    const boxes = [];
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let offset = 0; offset < data.length;) {
      const size = view.getUint32(offset);
      assert.ok(size >= 8 && offset + size <= data.length);
      const type = String.fromCharCode(
        ...data.subarray(offset + 4, offset + 8)
      );
      boxes.push({ type, data: data.subarray(offset + 8, offset + size) });
      offset += size;
    }
    return boxes;
  };
  for (const [index, id] of [
    [0, 1],
    [1, 2]
  ]) {
    const moov = children(first[index].bytes).find(
      (box) => box.type === 'moov'
    );
    const tracks = children(moov.data).filter((box) => box.type === 'trak');
    assert.equal(tracks.length, 1);
    const tkhd = children(tracks[0].data).find(
      (box) => box.type === 'tkhd'
    ).data;
    assert.equal(new DataView(tkhd.buffer, tkhd.byteOffset).getUint32(12), id);
    const mvex = children(moov.data).find((box) => box.type === 'mvex');
    const extensions = children(mvex.data);
    assert.equal(extensions.length, 1);
    assert.equal(extensions[0].type, 'trex');
    const trex = extensions[0].data;
    assert.equal(new DataView(trex.buffer, trex.byteOffset).getUint32(4), id);
  }

  const [sound] = muxer.pushAudio(audioSample(0n, true));
  assert.equal(sound.mime, audioMime);
  assert.equal(sound.track, 'audio');
  assert.equal(sound.randomAccessTime, 0.04);
  assert.equal(sound.startsRun, true);
  assert.equal(trackId(sound), 2);
  assert.equal(sequence(sound), 2);
  assert.equal(decodeTime(sound), 1920n);

  /* The same parameter sets with a different AVC level. */
  const changed = configuration('Z0LAC9olsBEAAAMAAQAAAwAUjxImoA==,aM4PyA==');
  const changedMime = 'video/mp4; codecs="' + changed.sps.info.codec + '"';
  assert.notEqual(changedMime, videoMime);
  const restart = muxer.push(picture(changed, 7200, 7200, true));
  assert.deepEqual(
    restart.map((s) => s.initialization),
    [true, false]
  );
  assert.ok(restart.every((s) => s.mime === changedMime));
  assert.equal(sequence(restart[1]), 3);
  const [next] = muxer.pushAudio(audioSample(1024n));
  assert.equal(next.mime, audioMime);
  assert.equal(next.track, 'audio');
  assert.equal(next.randomAccessTime, 2944 / 48000);
  assert.equal(next.startsRun, false);
  assert.equal(sequence(next), 4);
  assert.equal(decodeTime(next), 2944n);
});

test('retries separate-track startup without consuming initialization or sequence state', () => {
  const config = configuration();
  const muxer = createAvcMuxer({
    format: audioFormat(),
    origin: { video: 0, audio: 0n },
    separateTracks: true
  });
  const invalid = picture(config, 0, 0, true);
  invalid.unit.nalUnits = [];
  assert.throws(() => muxer.push(invalid), /no coded picture/);
  assert.equal(muxer.readOrigin(), undefined);
  assert.throws(() => muxer.pushAudio(audioSample(0n)), /initialization/);

  const first = muxer.push(picture(config, 0, 0, true));
  assert.deepEqual(
    first.map((s) => s.initialization),
    [true, true, false]
  );
  assert.equal(sequence(first[2]), 1);
  const [sound] = muxer.pushAudio(audioSample(0n, true));
  assert.equal(sequence(sound), 2);
  assert.equal(sound.mime, 'audio/mp4; codecs="mp4a.40.2"');
});
