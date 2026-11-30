import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createReceiveMetrics;
let readMp4Codecs;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createReceiveMetrics } = await server.ssrLoadModule(
    '/src/components/player/native/receiveMetrics.ts'
  ));
  ({ readMp4Codecs } = await server.ssrLoadModule(
    '/src/components/player/native/mp4Mime.ts'
  ));
});

after(async () => {
  await server?.close();
});

test('receive rate uses elapsed wall time and retains measured zero', () => {
  let time = 0;
  const metrics = createReceiveMetrics(() => time);
  metrics.add(100);
  assert.deepEqual(metrics.read(), {
    receivedBytes: 100,
    receiveRate: undefined
  });
  time = 2000;
  metrics.add(1000);
  assert.deepEqual(metrics.read(), { receivedBytes: 1100, receiveRate: 4000 });
  time = 3000;
  assert.deepEqual(metrics.read(), { receivedBytes: 1100, receiveRate: 0 });
});

test('reads actual codec identifiers without inventing missing fields', () => {
  assert.deepEqual(
    readMp4Codecs('video/mp4; codecs="avc1.640033, mp4a.40.2"'),
    {
      encoding: 'H.264 (avc1.640033)',
      audioEncoding: 'mp4a.40.2'
    }
  );
  assert.deepEqual(readMp4Codecs('video/mp4; codecs=av01.0.08M.08'), {
    encoding: 'AV1 (av01.0.08M.08)'
  });
  assert.deepEqual(readMp4Codecs('video/mp4'), {});
});
