import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createSampleFragment;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createSampleFragment } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/mp4SampleFragment.ts'
  ));
});

after(async () => server?.close());

const sampleParts = [Uint8Array.of(0x21, 0x10, 0x56)];

/* Complete fragments from the original writer, including the data offset,
 * 64-bit decode time and optional composition offset.
 */
test('preserves the AAC fragment without a composition offset', () => {
  const expected = Buffer.from(
    '000000646d6f6f66' +
      '000000106d6668640000000000000011' +
      '0000004c74726166' +
      '00000010746668640002000000000002' +
      '0000001474666474010000000000000100000001' +
      '000000207472756e00000701000000010000006c000004000000000302000000' +
      '0000000b6d646174211056',
    'hex'
  );
  const fragment = createSampleFragment(
    2,
    17,
    0x100000001n,
    1024,
    0x02000000,
    sampleParts
  );
  assert.deepEqual(Buffer.from(fragment), expected);
});

test('preserves AVC fragments with zero, positive and negative composition offsets', () => {
  for (const [offset, fields, encodedOffset] of [
    [0, '00000f01', '00000000'],
    [3000, '00000f01', '00000bb8'],
    [-3000, '01000f01', 'fffff448']
  ]) {
    const expected = Buffer.from(
      '000000686d6f6f66' +
        '000000106d6668640000000000000011' +
        '0000005074726166' +
        '00000010746668640002000000000001' +
        '0000001474666474010000000000000100000001' +
        '000000247472756e' +
        fields +
        '000000010000007000000bb80000000301010000' +
        encodedOffset +
        '0000000b6d646174211056',
      'hex'
    );
    const fragment = createSampleFragment(
      1,
      17,
      0x100000001n,
      3000,
      0x01010000,
      sampleParts,
      offset
    );
    assert.deepEqual(Buffer.from(fragment), expected);
  }
});

test('rejects out-of-range fragment fields', () => {
  for (const [index, value] of [
    [0, -1],
    [1, 0x100000000],
    [2, -1n],
    [2, 1n << 64n],
    [3, -1],
    [4, 0x100000000],
    [6, -0x80000001],
    [6, 0x100000000]
  ]) {
    const args = [1, 17, 0n, 3000, 0x02000000, sampleParts, 0];
    args[index] = value;
    assert.throws(() => createSampleFragment(...args), /MP4/);
  }
});

test('copies only the specified sample views and owns the final fragment', () => {
  const first = Uint8Array.of(0xff, 0x21, 0x10, 0xff);
  const second = Uint8Array.of(0xff, 0x56, 0xff);
  const fragment = createSampleFragment(2, 17, 0x100000001n, 1024, 0x02000000, [
    first.subarray(1, 3),
    second.subarray(1, 2)
  ]);
  const expected = createSampleFragment(
    2,
    17,
    0x100000001n,
    1024,
    0x02000000,
    sampleParts
  );
  assert.deepEqual(fragment, expected);
  first.fill(0);
  second.fill(0);
  assert.deepEqual(fragment, expected);
});

test('rejects oversized sample and fragment lengths before copying', () => {
  const part = new Uint8Array(1024 * 1024);
  /* Reuse one buffer to exercise 32-bit size limits without allocating
   * a multi-gigabyte input.
   */
  const parts = Array(4096).fill(part);
  assert.throws(
    () => createSampleFragment(2, 1, 0n, 1024, 0x02000000, parts),
    /MP4 unsigned integer out of range/
  );

  /* The mdat size fits, but the complete fragment exceeds the limit. */
  parts[parts.length - 1] = part.subarray(0, part.length - 9);
  assert.throws(
    () => createSampleFragment(2, 1, 0n, 1024, 0x02000000, parts),
    /MP4 data exceeds 32-bit size/
  );
});
