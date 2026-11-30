import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let getStreamStats;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ getStreamStats } = await server.ssrLoadModule(
    '/src/components/player/native/getStreamStats.ts'
  ));
});

after(async () => {
  await server?.close();
});

test('identifies all six stream formats and distinguishes HTTP and RTP JPEG', () => {
  for (const [format, label] of [
    ['JPEG', 'Still image (HTTP)'],
    ['MJPEG', 'MJPEG (HTTP)'],
    ['RTP_JPEG', 'MJPEG (RTSP over WebSocket)'],
    ['RTP_H264', 'RTSP (WebSocket)'],
    ['MP4_H264', 'MP4 (HTTP)'],
    ['MP4_AV1', 'MP4 (HTTP, AV1)']
  ]) {
    const stats = getStreamStats(format, 1920, 1080, 0, undefined);
    assert.deepEqual(stats[0], {
      section: 'Stream information',
      name: 'Stream type',
      value: label
    });
    assert.deepEqual(stats[1], {
      section: 'Stream information',
      name: 'Resolution',
      value: '1920x1080'
    });
    assert.deepEqual(stats.at(-1), {
      section: 'Transport',
      name: 'Refreshed',
      value: 0,
      unit: 'times'
    });
  }
});

test('separates encoded video, playback, receive and audio measurements', () => {
  const stats = getStreamStats('RTP_H264', 1920, 1080, 2, 0.567, {
    encoding: 'H.264 (avc1.640033)',
    frameRate: 29.976,
    bitrate: 1234567,
    playbackFrameRate: 29,
    droppedFrames: 1,
    droppedFramePercent: 0.0123,
    receiveRate: 1500000,
    receivedBytes: 2000000,
    startupTime: 0.825,
    uptime: 3661.9,
    audioEncoding: 'AAC-LC',
    audioBitrate: 64000,
    audioMuted: false
  });
  const find = (name) => stats.find((stat) => stat.name === name);
  assert.deepEqual(find('Video bitrate'), {
    section: 'Stream information',
    name: 'Video bitrate',
    value: 1.23,
    unit: 'Mbit/s'
  });
  assert.deepEqual(find('Playback frame rate'), {
    section: 'Playback',
    name: 'Playback frame rate',
    value: 29,
    unit: 'fps'
  });
  assert.deepEqual(find('Receive rate'), {
    section: 'Transport',
    name: 'Receive rate',
    value: 1.5,
    unit: 'Mbit/s'
  });
  assert.equal(find('Received data').value, 2);
  assert.equal(find('Received data').unit, 'MB');
  assert.equal(find('Startup time').value, 825);
  assert.equal(find('Uptime').value, '01:01:01');
  assert.equal(find('Dropped video frames %').value, 0.01);
  assert.equal(find('Volume').value, 56);
  assert.equal(find('Muted').value, 'No');
  assert.deepEqual(find('Bitrate'), {
    section: 'Audio',
    name: 'Bitrate',
    value: 64,
    unit: 'kbit/s'
  });
});

test('omits unavailable or invalid measurements but retains measured zeros', () => {
  const stats = getStreamStats('MP4_H264', 1280, 720, 1, 0, {
    frameRate: NaN,
    bitrate: undefined,
    receiveRate: 0,
    droppedFrames: 0,
    receivedBytes: 0
  });
  const find = (name) => stats.find((stat) => stat.name === name);
  assert.equal(find('Stream frame rate'), undefined);
  assert.equal(find('Video bitrate'), undefined);
  assert.equal(find('Receive rate').value, 0);
  assert.equal(find('Received data').value, 0);
  assert.equal(find('Dropped video frames').value, 0);
  assert.equal(find('Volume').value, 0);
  assert.equal(find('Muted'), undefined);
});

test('rejects negative measurements before rounding them to zero', () => {
  const stats = getStreamStats('RTP_H264', 640, 480, 0, undefined, {
    frameRate: -0.001,
    bitrate: -1,
    playbackFrameRate: -0.001,
    droppedFramePercent: -0.001,
    bufferAhead: -0.001,
    startupTime: -0.0001,
    receiveRate: -1,
    receivedBytes: -1,
    audioBitrate: -1
  });
  for (const name of [
    'Stream frame rate',
    'Video bitrate',
    'Playback frame rate',
    'Dropped video frames %',
    'Buffer ahead',
    'Startup time',
    'Receive rate',
    'Received data',
    'Bitrate'
  ]) {
    assert.equal(
      stats.find((stat) => stat.name === name),
      undefined
    );
  }
});
