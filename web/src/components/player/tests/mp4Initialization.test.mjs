import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let api;
let binary;
let configuration;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native';
  api = await server.ssrLoadModule(base + '/mp4/avcInitialization.ts');
  binary = await server.ssrLoadModule(base + '/mp4/mp4Boxes.ts');
  const { parseH264Format } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Format.ts'
  );
  const { createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/rtsp/h264/h264Configuration.ts'
  );
  configuration = (sets) =>
    createH264ParameterSetStore(
      parseH264Format('sprop-parameter-sets=' + sets)
    ).resolve(0);
});
after(async () => server?.close());

const baseline = 'Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA==';
const high = 'Z2QACqzZSWwEQAAAAwBAAAAMg8SJZYA=,aOvjyyLA';

/* Walk box boundaries rather than searching for four-character strings. */
const children = (data, start = 0) => {
  const result = new Map();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let offset = start; offset < data.length;) {
    const size = view.getUint32(offset);
    assert.ok(size >= 8 && offset + size <= data.length);
    const name = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
    assert.ok(!result.has(name));
    result.set(name, data.subarray(offset + 8, offset + size));
    offset += size;
  }
  return result;
};
const read32 = (data, offset) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(offset);

test('encodes integer boundaries without truncation', () => {
  assert.deepEqual([...binary.u32(0xffffffff)], [255, 255, 255, 255]);
  assert.deepEqual([...binary.i32(-1)], [255, 255, 255, 255]);
  assert.deepEqual([...binary.u64(0x100000000n)], [0, 0, 0, 1, 0, 0, 0, 0]);
  for (const value of [-1, 1.5, NaN, 0x100000000]) {
    assert.throws(() => binary.u32(value), /out of range/);
  }
  assert.throws(() => binary.box('abc'), /box type/);
  assert.throws(() => binary.fullBox('test', 0, 0x1000000), /out of range/);
});

test('writes active SPS and PPS and high-profile configuration fields', () => {
  for (const sets of [baseline, high]) {
    const config = configuration(sets);
    const record = api.avcDecoderConfiguration(config);
    const info = config.sps.info;
    assert.deepEqual(
      [...record.subarray(0, 6)],
      [1, info.profileIdc, info.profileCompatibility, info.levelIdc, 255, 225]
    );
    const view = new DataView(record.buffer);
    const spsEnd = 8 + view.getUint16(6);
    assert.deepEqual(record.subarray(8, spsEnd), config.sps.nal);
    assert.equal(record[spsEnd], 1);
    const ppsEnd = spsEnd + 3 + view.getUint16(spsEnd + 1);
    assert.deepEqual(record.subarray(spsEnd + 3, ppsEnd), config.pps.nal);
    assert.deepEqual(
      [...record.subarray(ppsEnd)],
      sets === high ? [253, 248, 248, 0] : []
    );
  }
});

test('writes a fragmented movie with empty sample tables and the negotiated dimensions', () => {
  const config = configuration(high);
  const { bytes, mime } = api.createAvcInitialization(config);
  assert.equal(mime, 'video/mp4; codecs="' + config.sps.info.codec + '"');
  const root = children(bytes);
  assert.deepEqual([...root.keys()], ['ftyp', 'moov']);
  const moov = children(root.get('moov'));
  assert.deepEqual([...moov.keys()], ['mvhd', 'trak', 'mvex']);
  assert.equal(read32(moov.get('mvhd'), 12), 90000);
  const trak = children(moov.get('trak'));
  assert.equal(read32(trak.get('tkhd'), 12), 1);
  const mdia = children(trak.get('mdia'));
  assert.equal(read32(mdia.get('mdhd'), 12), 90000);
  const minf = children(mdia.get('minf'));
  const stbl = children(minf.get('stbl'));
  for (const name of ['stts', 'stsc', 'stco'])
    assert.equal(read32(stbl.get(name), 4), 0);
  assert.equal(read32(stbl.get('stsz'), 8), 0);
  const avc1 = children(stbl.get('stsd'), 8).get('avc1');
  const view = new DataView(avc1.buffer, avc1.byteOffset, avc1.byteLength);
  assert.equal(view.getUint16(24), config.sps.info.width);
  assert.equal(view.getUint16(26), config.sps.info.height);
  assert.deepEqual(
    children(avc1, 78).get('avcC'),
    api.avcDecoderConfiguration(config)
  );
  assert.equal(read32(children(moov.get('mvex')).get('trex'), 4), 1);
});
