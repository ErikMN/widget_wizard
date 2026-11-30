import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createPlaybackMetrics;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createPlaybackMetrics } = await server.ssrLoadModule(
    '/src/components/player/native/playbackMetrics.ts'
  ));
});

after(async () => {
  await server?.close();
});

test('measures startup once and reports uptime for non-video playback', () => {
  let time = 100;
  const metrics = createPlaybackMetrics(() => time);
  assert.deepEqual(metrics.read(), {});
  time = 350;
  metrics.markPlaying(undefined);
  time = 1350;
  metrics.markPlaying(undefined);
  assert.deepEqual(metrics.read(), { startupTime: 0.25, uptime: 1 });
});

test('samples frame counters and the range containing the playhead', () => {
  let time = 0;
  let total = 100;
  let dropped = 2;
  const video = {
    currentTime: 12,
    buffered: { length: 2, start: (i) => [0, 10][i], end: (i) => [5, 14][i] },
    getVideoPlaybackQuality: () => ({
      totalVideoFrames: total,
      droppedVideoFrames: dropped
    })
  };
  const metrics = createPlaybackMetrics(() => time);
  metrics.markPlaying(video);
  assert.equal(metrics.read().playbackFrameRate, undefined);
  time = 1000;
  total = 130;
  dropped = 3;
  const result = metrics.read();
  assert.equal(result.playbackFrameRate, 29);
  assert.equal(result.totalFrames, 130);
  assert.equal(result.droppedFrames, 3);
  assert.equal(result.bufferAhead, 2);
  video.currentTime = 7;
  total = 0;
  dropped = 0;
  time = 2000;
  assert.equal(metrics.read().playbackFrameRate, undefined);
  assert.equal(metrics.read().bufferAhead, 0);
});

test('does not invent a playback rate when quality counters reset or are invalid', () => {
  let time = 0;
  let total = 100;
  let dropped = 10;
  const video = {
    currentTime: 0,
    buffered: { length: 0 },
    getVideoPlaybackQuality: () => ({
      totalVideoFrames: total,
      droppedVideoFrames: dropped
    })
  };
  const metrics = createPlaybackMetrics(() => time);
  metrics.markPlaying(video);
  metrics.read();
  time = 1000;
  total = 120;
  dropped = 1;
  assert.equal(metrics.read().playbackFrameRate, undefined);
  time = 2000;
  total = 150;
  dropped = 2;
  assert.equal(metrics.read().playbackFrameRate, 29);
  time = 3000;
  dropped = 151;
  assert.equal(metrics.read().totalFrames, undefined);
});

test('reports buffering and timing without optional browser quality counters', () => {
  const metrics = createPlaybackMetrics(() => 0);
  metrics.markPlaying({ currentTime: 0, buffered: { length: 0 } });
  assert.deepEqual(metrics.read(), {
    startupTime: 0,
    uptime: 0,
    bufferAhead: 0
  });
});
