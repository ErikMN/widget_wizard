import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createJpegMetrics;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createJpegMetrics } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/jpeg/jpegMetrics.ts'
  ));
});
after(async () => server?.close());

test('uses complete image sizes and RTP intervals across wraparound', () => {
  const metrics = createJpegMetrics(90000);
  const push = (ssrc, timestamp, size) =>
    metrics.push({
      ssrc,
      timestamp: timestamp >>> 0,
      data: new Uint8Array(size)
    });
  push(1, 0xffff0000, 100);
  push(1, 0xffff0000 + 45000, 200);
  push(1, 0xffff0000 + 90000, 400);
  assert.deepEqual(metrics.read(), {
    encoding: 'JPEG',
    frameRate: 2,
    bitrate: 2400
  });
  push(2, 0, 100);
  assert.deepEqual(metrics.read(), { encoding: 'JPEG' });
});
