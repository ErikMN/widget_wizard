import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createAacMetrics;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createAacMetrics } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/aac/aacMetrics.ts'
  ));
});
after(async () => server?.close());

test('reports negotiated AAC configuration and measures complete units in media time', () => {
  const metrics = createAacMetrics({
    codec: 'mp4a.40.2',
    sampleRate: 48000,
    channels: 2
  });
  const configuration = {
    audioEncoding: 'AAC-LC',
    audioSampleRate: 48000,
    audioChannels: 2
  };
  assert.deepEqual(metrics.read(), configuration);
  for (let i = 0; i < 50; i++) {
    metrics.push({
      duration: 960,
      data: new Uint8Array(160),
      discontinuity: i === 0
    });
  }
  assert.deepEqual(metrics.read(), { ...configuration, audioBitrate: 64000 });
  metrics.push({
    duration: 960,
    data: new Uint8Array(160),
    discontinuity: true
  });
  assert.deepEqual(metrics.read(), configuration);
});
