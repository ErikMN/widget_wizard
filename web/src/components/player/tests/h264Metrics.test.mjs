import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createH264Metrics;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createH264Metrics } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/h264/h264Metrics.ts'
  ));
});
after(async () => server?.close());

const sample = (duration, sizes, startsRun = false, codec = 'avc1.42c00a') => ({
  duration,
  startsRun,
  unit: {
    configuration: {
      sps: {
        info: {
          codec,
          profileIdc: Number.parseInt(codec.slice(5, 7), 16),
          profileCompatibility: Number.parseInt(codec.slice(7, 9), 16),
          levelIdc: Number.parseInt(codec.slice(9, 11), 16)
        }
      }
    },
    nalUnits: sizes.map((size) => new Uint8Array(size))
  }
});

test('counts pictures and NAL bytes over actual media durations', () => {
  const metrics = createH264Metrics();
  assert.deepEqual(metrics.push(sample(30000, [100, 200], true)), {
    encoding: 'H.264 (avc1.42c00a)',
    videoProfile: 'Baseline',
    videoLevel: '1.0'
  });
  assert.equal(metrics.push(sample(15000, [300])), undefined);
  assert.deepEqual(metrics.push(sample(45000, [600])), {
    encoding: 'H.264 (avc1.42c00a)',
    videoProfile: 'Baseline',
    videoLevel: '1.0',
    frameRate: 3,
    bitrate: 9600
  });
  assert.equal(metrics.push(sample(45000, [100])), undefined);
  assert.deepEqual(metrics.push(sample(45000, [100])), {
    encoding: 'H.264 (avc1.42c00a)',
    videoProfile: 'Baseline',
    videoLevel: '1.0',
    frameRate: 2,
    bitrate: 1600
  });
});

test('uses the full elapsed window when a sample crosses the reporting interval', () => {
  const metrics = createH264Metrics();
  assert.deepEqual(metrics.push(sample(180000, [200], true)), {
    encoding: 'H.264 (avc1.42c00a)',
    videoProfile: 'Baseline',
    videoLevel: '1.0',
    frameRate: 0.5,
    bitrate: 800
  });
});

test('resets partial and published rates at a new decoding run', () => {
  const metrics = createH264Metrics();
  metrics.push(sample(90000, [100], true));
  metrics.push(sample(45000, [200]));
  assert.deepEqual(metrics.push(sample(45000, [300], true, 'avc1.640029')), {
    encoding: 'H.264 (avc1.640029)',
    videoProfile: 'High',
    videoLevel: '4.1'
  });
  assert.deepEqual(metrics.push(sample(45000, [400], false, 'avc1.640029')), {
    encoding: 'H.264 (avc1.640029)',
    videoProfile: 'High',
    videoLevel: '4.1',
    frameRate: 2,
    bitrate: 5600
  });
});
