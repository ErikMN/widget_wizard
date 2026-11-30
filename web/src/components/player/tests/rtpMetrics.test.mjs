import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createRtpMetrics;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createRtpMetrics } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/rtpMetrics.ts'
  ));
});

after(async () => {
  await server?.close();
});

test('counts discontinuities independently by track and handles sequence wrap and source changes', () => {
  const metrics = createRtpMetrics(() => 0);
  const packet = (track, ssrc, sequenceNumber) =>
    metrics.packet(track, { ssrc, sequenceNumber });
  packet('video', 1, 65535);
  packet('audio', 2, 12);
  packet('video', 1, 0);
  packet('audio', 2, 14);
  packet('video', 3, 100);
  packet('video', 3, 100);
  metrics.addBytes(200);
  assert.deepEqual(metrics.read(), {
    receivedBytes: 200,
    receiveRate: undefined,
    rtpPackets: 6,
    sequenceGaps: 2
  });
});
