import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAvcMediaSegment;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createAvcMediaSegment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/avcMediaSegment.ts'
  ));
});
after(async () => server?.close());

const bytes = (...values) => Uint8Array.of(...values);
const sample = (pts, dts, options = {}) => ({
  unit: {
    isIdr: true,
    nalUnits: [bytes(0x67, 1), bytes(0x68, 2), bytes(6, 5), bytes(0x65, 3)]
  },
  presentationTimestamp: pts,
  decodeTimestamp: dts,
  compositionOffset: pts - dts,
  duration: 3600,
  ...options
});
const children = (data) => {
  const result = new Map();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let offset = 0; offset < data.length;) {
    const size = view.getUint32(offset);
    assert.ok(size >= 8 && offset + size <= data.length);
    const name = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
    result.set(name, data.subarray(offset + 8, offset + size));
    offset += size;
  }
  return result;
};
const view = (data) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);

test('writes a relative data offset and four-byte NAL lengths without parameter sets', () => {
  const result = createAvcMediaSegment(sample(0, -7200), 1, -7200);
  const root = children(result);
  assert.deepEqual([...root.keys()], ['moof', 'mdat']);
  const moof = children(root.get('moof'));
  assert.equal(view(moof.get('mfhd')).getUint32(4), 1);
  const traf = children(moof.get('traf'));
  assert.equal(view(traf.get('tfhd')).getUint32(0), 0x020000);
  assert.equal(view(traf.get('tfhd')).getUint32(4), 1);
  assert.equal(view(traf.get('tfdt')).getBigUint64(4), 0n);
  const trun = view(traf.get('trun'));
  assert.equal(trun.getUint32(0), 0xf01);
  assert.equal(trun.getUint32(4), 1);
  assert.equal(trun.getInt32(8), root.get('moof').length + 16);
  assert.equal(trun.getUint32(12), 3600);
  assert.equal(trun.getUint32(16), root.get('mdat').length);
  assert.equal(trun.getUint32(20), 0x02000000);
  assert.equal(trun.getUint32(24), 7200);
  assert.deepEqual(
    root.get('mdat'),
    bytes(0, 0, 0, 2, 6, 5, 0, 0, 0, 2, 0x65, 3)
  );
});

test('writes signed offsets and decode times beyond the 32-bit clock range', () => {
  const dts = 0x100000000;
  const root = children(
    createAvcMediaSegment(
      sample(dts - 3600, dts, {
        unit: { isIdr: false, nalUnits: [bytes(0x41, 1)] }
      }),
      42,
      0
    )
  );
  const traf = children(children(root.get('moof')).get('traf'));
  assert.equal(view(traf.get('tfdt')).getBigUint64(4), BigInt(dts));
  const trun = view(traf.get('trun'));
  assert.equal(trun.getUint32(0), 0x01000f01);
  assert.equal(trun.getUint32(20), 0x01010000);
  assert.equal(trun.getInt32(24), -3600);
});

test('rejects invalid timing, offsets and access units instead of truncating', () => {
  for (const input of [
    sample(0, -1),
    sample(0, 0, { duration: 0 }),
    sample(0, 0, { duration: 0x100000000 }),
    sample(0, 0, { compositionOffset: 1 }),
    sample(0x100000000, 0),
    sample(0, 0x80000001),
    sample(0, 0, { unit: { isIdr: true, nalUnits: [bytes(0x67, 1)] } }),
    sample(0, 0, { unit: { isIdr: true, nalUnits: [bytes(0x41, 1)] } }),
    sample(0, 0, {
      unit: { isIdr: true, nalUnits: [bytes(0x65, 1), bytes(0x82, 1)] }
    })
  ]) {
    assert.throws(() => createAvcMediaSegment(input, 1, 0), /MP4/);
  }
});
