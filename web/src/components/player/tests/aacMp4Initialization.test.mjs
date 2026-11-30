import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAvcInitialization;
let createAacInitialization;
let configuration;
let audioFormat;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native';
  ({ createAvcInitialization } = await server.ssrLoadModule(
    base + '/mp4/avcInitialization.ts'
  ));
  ({ createAacInitialization } = await server.ssrLoadModule(
    base + '/mp4/aacTrack.ts'
  ));
  const { parseH264Format } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Format.ts'
  );
  const { createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Configuration.ts'
  );
  const { parseAacFormat } = await server.ssrLoadModule(
    base + '/rtsp/aac/aacFormat.ts'
  );
  configuration = createH264ParameterSetStore(
    parseH264Format(
      'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
    )
  ).resolve(0);
  audioFormat = (config = '118856e500', clockRate = 48000, channels = 1) =>
    parseAacFormat({
      encoding: 'MPEG4-GENERIC',
      payloadType: 97,
      clockRate,
      channels,
      formatParameters:
        'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=' +
        config +
        ';sizelength=13;indexlength=3;indexdeltalength=3;bitrate=32000'
    });
});
after(async () => server?.close());

const view = (data) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);
const boxes = (data, start = 0) => {
  const output = [];
  for (let offset = start; offset < data.length;) {
    const size = view(data).getUint32(offset);
    assert.ok(size >= 8 && offset + size <= data.length);
    const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
    output.push({ type, data: data.subarray(offset + 8, offset + size) });
    offset += size;
  }
  return output;
};
const child = (data, type, start = 0) =>
  boxes(data, start).find((box) => box.type === type).data;

test('adds an AAC track with the negotiated sample rate and channel count', () => {
  for (const format of [audioFormat(), audioFormat('1210', 44100, 2)]) {
    const result = createAvcInitialization(configuration, format);
    assert.equal(
      result.mime,
      'video/mp4; codecs="' +
        configuration.sps.info.codec +
        ', ' +
        format.codec +
        '"'
    );
    const moov = child(result.bytes, 'moov');
    const tracks = boxes(moov)
      .filter((box) => box.type === 'trak')
      .map((box) => box.data);
    assert.equal(tracks.length, 2);
    assert.equal(view(child(tracks[0], 'tkhd')).getUint32(12), 1);
    const tkhd = view(child(tracks[1], 'tkhd'));
    assert.equal(tkhd.getUint32(12), 2);
    assert.equal(tkhd.getUint16(36), 0x100);
    const mdia = child(tracks[1], 'mdia');
    assert.equal(view(child(mdia, 'mdhd')).getUint32(12), format.sampleRate);
    assert.equal(
      String.fromCharCode(...child(mdia, 'hdlr').subarray(8, 12)),
      'soun'
    );
    const minf = child(mdia, 'minf');
    assert.ok(child(minf, 'smhd'));
    const stbl = child(minf, 'stbl');
    const entry = child(child(stbl, 'stsd'), 'mp4a', 8);
    assert.equal(view(entry).getUint16(16), format.channels);
    assert.equal(view(entry).getUint32(24), format.sampleRate * 65536);
    const esds = child(entry, 'esds', 28);
    const asc = [...format.audioSpecificConfig];
    assert.deepEqual(
      [...esds],
      [
        0,
        0,
        0,
        0,
        3,
        23 + asc.length,
        0,
        2,
        0,
        4,
        15 + asc.length,
        0x40,
        0x15,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0x7d,
        0,
        5,
        asc.length,
        ...asc,
        6,
        1,
        2
      ]
    );
    assert.deepEqual(
      boxes(child(moov, 'mvex')).map((box) => view(box.data).getUint32(4)),
      [1, 2]
    );
    const mvhd = child(moov, 'mvhd');
    assert.equal(view(mvhd).getUint32(mvhd.length - 4), 3);
  }
});

test('leaves video-only initialization unchanged when audio is absent', () => {
  const a = createAvcInitialization(configuration);
  const b = createAvcInitialization(configuration, audioFormat());
  const videoTrack = (result) =>
    boxes(child(result.bytes, 'moov')).find((box) => box.type === 'trak').data;
  assert.deepEqual(videoTrack(a), videoTrack(b));
  assert.deepEqual(
    boxes(child(a.bytes, 'moov')).map((box) => box.type),
    ['mvhd', 'trak', 'mvex']
  );
});

test('rejects rates that cannot be represented by the audio sample entry', () => {
  const format = audioFormat('1008', 96000);
  assert.throws(
    () => createAvcInitialization(configuration, format),
    /MP4 AAC sample entry/
  );
  assert.throws(() => createAacInitialization(format), /MP4 AAC sample entry/);
});

test('preserves track descriptions when emitting independent initialization segments', () => {
  for (const format of [audioFormat(), audioFormat('1210', 44100, 2)]) {
    const combined = child(
      createAvcInitialization(configuration, format).bytes,
      'moov'
    );
    const tracks = boxes(combined).filter((box) => box.type === 'trak');
    const extensions = boxes(child(combined, 'mvex'));
    const video = createAvcInitialization(configuration);
    const audio = createAacInitialization(format);
    assert.equal(audio.mime, 'audio/mp4; codecs="' + format.codec + '"');
    for (const [index, result] of [video, audio].entries()) {
      assert.deepEqual(
        boxes(result.bytes).map((box) => box.type),
        ['ftyp', 'moov']
      );
      const moov = child(result.bytes, 'moov');
      assert.deepEqual(
        boxes(moov).map((box) => box.type),
        ['mvhd', 'trak', 'mvex']
      );
      assert.deepEqual(child(moov, 'trak'), tracks[index].data);
      assert.deepEqual(boxes(child(moov, 'mvex')), [extensions[index]]);
      const mvhd = child(moov, 'mvhd');
      assert.equal(view(mvhd).getUint32(12), 90000);
      assert.equal(view(mvhd).getUint32(mvhd.length - 4), index + 2);
    }
    const brands = child(audio.bytes, 'ftyp');
    assert.equal(String.fromCharCode(...brands.subarray(0, 4)), 'iso6');
    assert.equal(String.fromCharCode(...brands.subarray(8)), 'iso6mp41');
  }
});
