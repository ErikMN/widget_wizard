import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAvcMuxer;
let configuration;
before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true } });
  const base = '/src/components/player/native';
  ({ createAvcMuxer } = await server.ssrLoadModule(base + '/mp4/avcMuxer.ts'));
  const { parseH264Format } = await server.ssrLoadModule(base + '/rtsp/h264/h264Format.ts');
  const { createH264ParameterSetStore } = await server.ssrLoadModule(base + '/rtsp/h264/h264Configuration.ts');
  configuration = () => createH264ParameterSetStore(parseH264Format(
    'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
  )).resolve(0);
});
after(async () => server?.close());

const picture = (config, pts, dts, startsRun = false) => ({
  unit: { configuration: config, isIdr: startsRun, nalUnits: [Uint8Array.of(startsRun ? 0x65 : 0x41, 1)] },
  startsRun, presentationTimestamp: pts, decodeTimestamp: dts,
  compositionOffset: pts - dts, duration: 3600
});
const sequence = (segment) => new DataView(segment.bytes.buffer).getUint32(20);

test('maintains one origin and sequence across configuration changes and gaps', () => {
  const a = configuration();
  const b = configuration();
  const muxer = createAvcMuxer();
  const first = muxer.push(picture(a, 0, -3600, true));
  assert.deepEqual(first.map((s) => s.initialization), [true, false]);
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
  assert.deepEqual(restart.map((s) => s.initialization), [true, false]);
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
