import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAacMediaSegment;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createAacMediaSegment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/aacMediaSegment.ts'
  ));
});
after(async () => server?.close());

const view = (bytes) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const child = (bytes, type) => {
  for (let offset = 0; offset < bytes.length;) {
    const size = view(bytes).getUint32(offset);
    assert.ok(size >= 8 && offset + size <= bytes.length);
    if (
      String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)) === type
    ) {
      return bytes.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  throw new Error('Missing box ' + type);
};
const unit = {
  timestamp: 42,
  ssrc: 1,
  data: Uint8Array.of(0x21, 0x10, 0x56),
  duration: 1024,
  discontinuity: true
};

test('writes an AAC sample on the audio track with a 64-bit decode time', () => {
  for (const duration of [960, 1024]) {
    const bytes = createAacMediaSegment(
      { ...unit, duration },
      17,
      0x100000001n
    );
    const moof = child(bytes, 'moof');
    const traf = child(moof, 'traf');
    assert.equal(view(child(moof, 'mfhd')).getUint32(4), 17);
    assert.equal(view(child(traf, 'tfhd')).getUint32(0), 0x020000);
    assert.equal(view(child(traf, 'tfhd')).getUint32(4), 2);
    assert.equal(view(child(traf, 'tfdt')).getUint32(0), 0x01000000);
    assert.equal(view(child(traf, 'tfdt')).getBigUint64(4), 0x100000001n);
    const trun = view(child(traf, 'trun'));
    assert.equal(trun.byteLength, 24);
    assert.equal(trun.getUint32(0), 0x701);
    assert.equal(trun.getUint32(4), 1);
    assert.equal(trun.getInt32(8), moof.length + 16);
    assert.equal(trun.getUint32(12), duration);
    assert.equal(trun.getUint32(16), unit.data.length);
    assert.equal(trun.getUint32(20), 0x02000000);
    assert.deepEqual(child(bytes, 'mdat'), unit.data);
  }
});

test('rejects invalid AAC sample lengths, durations and decode times', () => {
  for (const data of [new Uint8Array(0), new Uint8Array(8192)]) {
    assert.throws(
      () => createAacMediaSegment({ ...unit, data }, 1, 0n),
      /Invalid MP4 AAC sample/
    );
  }
  assert.throws(
    () => createAacMediaSegment({ ...unit, duration: 1 }, 1, 0n),
    /Invalid MP4 AAC sample/
  );
  assert.throws(() => createAacMediaSegment(unit, 1, -1n));
  assert.throws(() => createAacMediaSegment(unit, 1, 1n << 64n));
  assert.throws(() => createAacMediaSegment(unit, -1, 0n));
});
