import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createMp4Sink;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ createMp4Sink } = await server.ssrLoadModule(
    '/src/components/player/native/mp4/mp4Sink.ts'
  ));
});
after(async () => server?.close());

const mime = 'video/mp4; codecs="avc1.640029"';
const other = 'video/mp4; codecs="avc1.42c00a"';
const audioMime = 'audio/mp4; codecs="mp4a.40.2"';
const originals = {
  MediaSource: globalThis.MediaSource,
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL
};
afterEach(() => {
  globalThis.MediaSource = originals.MediaSource;
  URL.createObjectURL = originals.createObjectURL;
  URL.revokeObjectURL = originals.revokeObjectURL;
});

class TestBuffer extends EventTarget {
  operations = [];
  updating = false;
  ranges = [];
  quotaFailures = 0;
  quotaEviction;
  get buffered() {
    const ranges = this.ranges.map(([start, end]) => [start, end]);
    return {
      length: ranges.length,
      start: (i) => ranges[i][0],
      end: (i) => ranges[i][1]
    };
  }
  update(operation) {
    assert.equal(this.updating, false);
    this.updating = true;
    this.operations.push(operation);
  }
  appendBuffer(bytes) {
    if (this.quotaFailures > 0) {
      this.quotaFailures--;
      this.quotaEviction?.();
      throw new DOMException('Full', 'QuotaExceededError');
    }
    this.update(['append', ...bytes]);
  }
  remove(start, end) {
    this.update(['remove', start, end]);
    /* MSE may remove through the next random access point. */
    const boundary = this.keyframes.find((time) => time >= end) ?? Infinity;
    this.ranges = this.ranges.flatMap(([first, last]) =>
      last > boundary ? [[Math.max(first, boundary), last]] : []
    );
  }
  keyframes = [];
  changeType(type) {
    assert.equal(this.updating, false);
    this.operations.push(['type', type]);
  }
  complete() {
    this.updating = false;
    this.dispatchEvent(new Event('updateend'));
  }
}
class TestSource extends EventTarget {
  readyState = 'closed';
  buffer = new TestBuffer();
  audioBuffer = new TestBuffer();
  allocations = [];
  rejectAudioAllocation = false;
  static isTypeSupported(type) {
    return type === mime || type === other || type === audioMime;
  }
  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('sourceopen'));
  }
  addSourceBuffer(type) {
    assert.ok(TestSource.isTypeSupported(type));
    if (
      this.buffer.operations.length ||
      this.audioBuffer.operations.length ||
      (type === audioMime && this.rejectAudioAllocation)
    ) {
      throw new DOMException(
        'Cannot allocate another SourceBuffer',
        'QuotaExceededError'
      );
    }
    this.allocations.push(type);
    return type === audioMime ? this.audioBuffer : this.buffer;
  }
  endOfStream() {
    assert.equal(this.buffer.updating, false);
    assert.equal(this.audioBuffer.updating, false);
    this.readyState = 'ended';
  }
}
class TestVideo extends EventTarget {
  currentTime = 0;
  ended = false;
  pause() {}
  load() {}
  removeAttribute() {
    this.src = undefined;
  }
}
const segment = (
  value,
  initialization = false,
  type = mime,
  metadata = {}
) => ({
  mime: type,
  initialization,
  bytes: Uint8Array.of(value),
  ...metadata
});
const setup = (separateTracks = false) => {
  let source;
  let revoked = 0;
  let ended = 0;
  const errors = [];
  const video = new TestVideo();
  globalThis.MediaSource = TestSource;
  URL.createObjectURL = (value) => {
    source = value;
    return 'blob:test';
  };
  URL.revokeObjectURL = () => {
    revoked++;
  };
  const sink = createMp4Sink(
    video,
    () => {
      ended++;
    },
    (error) => errors.push(error),
    { separateTracks }
  );
  return {
    sink,
    video,
    source,
    buffer: source.buffer,
    errors,
    get revoked() {
      return revoked;
    },
    get ended() {
      return ended;
    }
  };
};

test('serializes appends and codec changes and waits for playback to end', () => {
  const stream = setup();
  stream.sink.push([
    segment(1, true),
    segment(2),
    segment(3, true, other),
    segment(4, false, other)
  ]);
  stream.sink.finish();
  assert.deepEqual(stream.buffer.operations, []);
  stream.source.open();
  assert.deepEqual(stream.buffer.operations, [['append', 1]]);
  stream.buffer.complete();
  stream.buffer.complete();
  stream.buffer.complete();
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['type', other],
    ['append', 3],
    ['append', 4]
  ]);
  assert.equal(stream.source.readyState, 'ended');
  assert.equal(stream.ended, 0);
  stream.video.dispatchEvent(new Event('ended'));
  assert.equal(stream.ended, 1);
  assert.equal(stream.video.src, undefined);
  assert.equal(stream.revoked, 1);
  assert.deepEqual(stream.errors, []);
});

test('stops before sourceopen or during an append without starting later work', () => {
  const unopened = setup();
  unopened.sink.push([segment(1, true)]);
  unopened.sink.stop();
  unopened.source.open();
  assert.deepEqual(unopened.buffer.operations, []);
  assert.equal(unopened.revoked, 1);
  const active = setup();
  active.source.open();
  active.sink.push([segment(1, true), segment(2)]);
  active.sink.stop();
  active.buffer.complete();
  assert.deepEqual(active.buffer.operations, [['append', 1]]);
  assert.equal(active.video.src, undefined);
  assert.equal(active.ended, 0);
});

test('bounds pending data when sourceopen or updateend is delayed', () => {
  const stream = setup();
  assert.throws(
    () => stream.sink.push(Array.from({ length: 513 }, () => segment(1, true))),
    /storage limits/
  );
  assert.throws(
    () =>
      stream.sink.push([
        { ...segment(1, true), bytes: new Uint8Array(64 * 1024 * 1024 + 1) }
      ]),
    /storage limits/
  );
  stream.sink.push([segment(2, true)]);
  stream.source.open();
  assert.deepEqual(stream.buffer.operations, [['append', 2]]);
  stream.sink.stop();
});

test('evicts only through an appended IDR behind the playhead', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 0 }),
    segment(3, false, mime, { randomAccessTime: 5 })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 5]];
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 25]];
  stream.buffer.keyframes = [0, 5, 25];
  stream.buffer.complete();
  stream.sink.push([segment(4)]);
  stream.video.currentTime = 15;
  stream.video.dispatchEvent(new Event('timeupdate'));
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['append', 3],
    ['remove', 0, 5 - 1 / 90000],
    ['append', 4]
  ]);
  stream.sink.stop();
});

test('does not evict a long GOP when its next IDR is unplayed', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 0 })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 35]];
  stream.buffer.keyframes = [0, 30];
  stream.buffer.complete();
  stream.video.currentTime = 26;
  stream.sink.push([segment(3)]);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['append', 3]
  ]);
  stream.sink.stop();
});

test('retries a quota-limited append only through a played IDR', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 10 })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[6, 20]];
  stream.buffer.keyframes = [10, 20];
  stream.buffer.complete();
  stream.video.currentTime = 15;
  stream.buffer.quotaFailures = 1;
  stream.sink.push([segment(3)]);
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['remove', 0, 10 - 1 / 90000],
    ['append', 3]
  ]);
  stream.sink.stop();
});

test('does not reclaim an unplayed GOP to recover quota', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true)]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 20]];
  stream.buffer.keyframes = [0, 20];
  stream.video.currentTime = 15;
  stream.buffer.quotaFailures = 1;
  stream.sink.push([segment(2)]);
  assert.equal(stream.errors.length, 1);
  assert.deepEqual(stream.buffer.operations, [['append', 1]]);
});

test('crosses only confirmed run gaps, including after endOfStream', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 0, startsRun: true }),
    segment(3, true),
    segment(4, false, mime, { randomAccessTime: 20, startsRun: true })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 1]];
  stream.buffer.complete();
  stream.video.dispatchEvent(new Event('playing'));
  stream.buffer.complete();
  stream.buffer.ranges = [
    [0, 1],
    [20, 20.04]
  ];
  stream.buffer.complete();
  stream.sink.finish();
  assert.equal(stream.source.readyState, 'ended');
  stream.video.currentTime = 1;
  stream.video.dispatchEvent(new Event('waiting'));
  assert.equal(stream.video.currentTime, 20);
  stream.sink.stop();
});

test('allows append across a temporary reorder gap without seeking', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true), segment(2), segment(3)]);
  stream.buffer.complete();
  stream.buffer.ranges = [
    [0, 1],
    [20, 20.04]
  ];
  stream.video.currentTime = 1;
  stream.buffer.complete();
  stream.video.dispatchEvent(new Event('waiting'));
  assert.equal(stream.video.currentTime, 1);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['append', 3]
  ]);
  stream.sink.stop();
});

test('starts at a positive first presentation time without changing media timestamps', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 2, startsRun: true })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[2, 3]];
  stream.buffer.complete();
  assert.equal(stream.video.currentTime, 2);
  stream.sink.stop();
});

test('reports unsupported initialization and asynchronous failures once', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true, 'unsupported')]);
  assert.equal(stream.errors.length, 1);
  assert.equal(stream.video.src, undefined);
  const active = setup();
  active.source.open();
  active.sink.push([segment(1, true), segment(2)]);
  active.buffer.dispatchEvent(new Event('error'));
  active.buffer.complete();
  active.video.dispatchEvent(new Event('error'));
  assert.equal(active.errors.length, 1);
  assert.deepEqual(active.buffer.operations, [['append', 1]]);
});

test('does not reuse an IDR removed by browser eviction', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([
    segment(1, true),
    segment(2, false, mime, { randomAccessTime: 5 })
  ]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 10]];
  stream.buffer.complete();
  /* The browser has reclaimed the earlier GOP independently. */
  stream.buffer.ranges = [[8, 25]];
  stream.buffer.keyframes = [8, 25];
  stream.video.currentTime = 20;
  stream.sink.push([segment(3)]);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 2],
    ['append', 3]
  ]);
  stream.sink.stop();
});

test('completes an empty stream without waiting for a video ended event', () => {
  for (const initialization of [false, true]) {
    const stream = setup();
    stream.source.open();
    if (initialization) {
      stream.sink.push([segment(1, true)]);
      stream.buffer.complete();
    }
    stream.sink.finish();
    assert.equal(stream.ended, 1);
    assert.equal(stream.video.src, undefined);
    assert.deepEqual(stream.errors, []);
  }
});

const videoSegment = (
  value,
  initialization = false,
  metadata = {},
  type = mime
) => segment(value, initialization, type, { track: 'video', ...metadata });
const audioSegment = (value, initialization = false, metadata = {}) =>
  segment(value, initialization, audioMime, { track: 'audio', ...metadata });

test('routes separate tracks fairly and drains both queues before ending', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3),
    audioSegment(4),
    videoSegment(5, true, {}, other),
    audioSegment(6)
  ]);
  stream.sink.finish();
  stream.source.open();
  assert.deepEqual(stream.buffer.operations, [['append', 1]]);
  stream.buffer.complete();
  assert.deepEqual(audio.operations, [['append', 2]]);
  audio.complete();
  stream.buffer.complete();
  audio.complete();
  stream.buffer.complete();
  audio.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 3],
    ['type', other],
    ['append', 5]
  ]);
  assert.deepEqual(audio.operations, [
    ['append', 2],
    ['append', 4],
    ['append', 6]
  ]);
  assert.equal(stream.source.readyState, 'ended');
  stream.video.dispatchEvent(new Event('ended'));
  assert.equal(stream.ended, 1);
  assert.deepEqual(stream.errors, []);
});

test('lets audio progress while video is ahead and preserves per-track order', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3),
    audioSegment(4)
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [[0, 20]];
  stream.buffer.complete();
  audio.complete();
  stream.sink.push([videoSegment(5), videoSegment(6), audioSegment(7)]);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 3]
  ]);
  assert.deepEqual(audio.operations, [
    ['append', 2],
    ['append', 4],
    ['append', 7]
  ]);
  audio.complete();
  stream.video.currentTime = 11;
  stream.video.dispatchEvent(new Event('timeupdate'));
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 3],
    ['append', 5],
    ['append', 6]
  ]);
  stream.sink.stop();
});

test('waits for a common buffered run boundary before seeking', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3, false, { randomAccessTime: 2, startsRun: true }),
    audioSegment(4, false, { randomAccessTime: 3, startsRun: true })
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [[2, 4]];
  stream.buffer.complete();
  assert.equal(stream.video.currentTime, 0);
  audio.ranges = [[3, 4]];
  audio.complete();
  assert.equal(stream.video.currentTime, 3);
  stream.sink.stop();
});

test('crosses a confirmed audio gap only when video is also buffered', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3, false, { randomAccessTime: 0, startsRun: true }),
    audioSegment(4, false, { randomAccessTime: 0, startsRun: true }),
    audioSegment(5, false, { randomAccessTime: 3, startsRun: true })
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [[0, 5]];
  stream.buffer.complete();
  audio.ranges = [[0, 1]];
  audio.complete();
  audio.ranges = [
    [0, 1],
    [3, 5]
  ];
  audio.complete();
  stream.video.currentTime = 1;
  stream.video.dispatchEvent(new Event('waiting'));
  assert.equal(stream.video.currentTime, 3);
  stream.sink.stop();
});

test('does not cross an unconfirmed video gap coinciding with an audio run start', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3),
    audioSegment(4, false, { randomAccessTime: 3, startsRun: true })
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [
    [0, 1],
    [3, 5]
  ];
  stream.buffer.complete();
  audio.ranges = [
    [0, 1],
    [3, 5]
  ];
  audio.complete();
  stream.video.currentTime = 1;
  stream.video.dispatchEvent(new Event('waiting'));
  assert.equal(stream.video.currentTime, 1);
  stream.sink.stop();
});

test('evicts audio at its own random access boundary without removing video', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3),
    audioSegment(4, false, { randomAccessTime: 5 })
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [[0, 20]];
  stream.buffer.complete();
  audio.ranges = [[0, 20]];
  audio.keyframes = [5, 20];
  audio.complete();
  stream.video.currentTime = 15;
  stream.sink.push([audioSegment(5)]);
  assert.deepEqual(audio.operations, [
    ['append', 2],
    ['append', 4],
    ['remove', 0, 5 - 1 / 90000]
  ]);
  audio.complete();
  assert.deepEqual(audio.operations.at(-1), ['append', 5]);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 3]
  ]);
  stream.sink.stop();
});

test('enforces the shared queue limit and validates routing atomically', () => {
  const stream = setup(true);
  stream.sink.push(Array.from({ length: 256 }, () => videoSegment(1, true)));
  assert.throws(
    () =>
      stream.sink.push(
        Array.from({ length: 257 }, () => audioSegment(2, true))
      ),
    /storage limits/
  );
  assert.throws(
    () => stream.sink.push([audioSegment(2, true), segment(3, true)]),
    /segment track/
  );
  stream.source.open();
  assert.deepEqual(stream.source.allocations, []);
  assert.deepEqual(stream.buffer.operations, []);
  assert.deepEqual(stream.source.audioBuffer.operations, []);
  stream.sink.stop();
  const single = setup();
  assert.throws(
    () => single.sink.push([audioSegment(2, true)]),
    /segment track/
  );
  single.sink.stop();
});

test('fails once on either buffer error and on completion with a missing selected track', () => {
  const failed = setup(true);
  failed.source.open();
  failed.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3)
  ]);
  failed.buffer.complete();
  failed.source.audioBuffer.dispatchEvent(new Event('error'));
  failed.source.audioBuffer.complete();
  failed.buffer.dispatchEvent(new Event('error'));
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.video.src, undefined);
  assert.deepEqual(failed.buffer.operations, [['append', 1]]);

  const missing = setup(true);
  missing.source.open();
  missing.sink.push([videoSegment(1, true), videoSegment(3)]);
  missing.sink.finish();
  missing.buffer.complete();
  missing.buffer.complete();
  assert.match(missing.errors[0].message, /selected track/);
  assert.equal(missing.ended, 0);
});

test('requires confirmation at the start of each staggered future range', () => {
  for (const confirmed of [false, true]) {
    const stream = setup(true);
    const audio = stream.source.audioBuffer;
    stream.source.open();
    stream.sink.push([
      videoSegment(1, true),
      audioSegment(2, true),
      videoSegment(3, false, { randomAccessTime: 2, startsRun: confirmed }),
      audioSegment(4, false, { randomAccessTime: 3, startsRun: true })
    ]);
    stream.buffer.complete();
    audio.complete();
    stream.buffer.ranges = [
      [0, 1],
      [2, 5]
    ];
    stream.buffer.complete();
    audio.ranges = [
      [0, 1],
      [3, 5]
    ];
    audio.complete();
    stream.video.currentTime = 1;
    stream.video.dispatchEvent(new Event('waiting'));
    assert.equal(stream.video.currentTime, confirmed ? 3 : 1);
    stream.sink.stop();
  }
});

test('does not use a random access point evicted during a quota-limited append', () => {
  const stream = setup(true);
  const audio = stream.source.audioBuffer;
  stream.source.open();
  stream.sink.push([
    videoSegment(1, true),
    audioSegment(2, true),
    videoSegment(3, false, { randomAccessTime: 0 }),
    audioSegment(4, false, { randomAccessTime: 10 })
  ]);
  stream.buffer.complete();
  audio.complete();
  stream.buffer.ranges = [[0, 20]];
  stream.buffer.complete();
  audio.ranges = [[6, 20]];
  audio.keyframes = [10, 20];
  audio.complete();
  stream.video.currentTime = 15;
  audio.quotaFailures = 1;
  audio.quotaEviction = () => {
    audio.ranges = [[12, 20]];
    audio.keyframes = [20];
  };
  stream.sink.push([audioSegment(5)]);
  assert.equal(stream.errors.length, 1);
  assert.deepEqual(audio.operations, [
    ['append', 2],
    ['append', 4]
  ]);
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1],
    ['append', 3]
  ]);
  assert.equal(stream.video.src, undefined);
});

test('reports a missing track at finish even when the other queue is blocked', () => {
  for (const missingAudio of [false, true]) {
    const stream = setup(true);
    const audio = stream.source.audioBuffer;
    stream.source.open();
    const sample = missingAudio ? videoSegment : audioSegment;
    const buffer = missingAudio ? stream.buffer : audio;
    stream.sink.push([videoSegment(1, true), audioSegment(2, true), sample(3)]);
    stream.buffer.complete();
    audio.complete();
    buffer.ranges = [[0, 20]];
    buffer.complete();
    stream.sink.push([sample(4)]);
    assert.equal(buffer.updating, false);
    stream.sink.finish();
    assert.equal(stream.errors.length, 1);
    assert.match(stream.errors[0].message, /selected track/);
    assert.equal(stream.video.src, undefined);
    assert.equal(stream.ended, 0);
  }
});

test('counts the active append in the shared limit until updateend', () => {
  const stream = setup(true);
  stream.source.open();
  stream.sink.push([videoSegment(1, true)]);
  assert.deepEqual(stream.buffer.operations, []);
  stream.sink.push(Array.from({ length: 511 }, () => audioSegment(2, true)));
  assert.deepEqual(stream.source.allocations, [mime, audioMime]);
  assert.throws(() => stream.sink.push([videoSegment(3)]), /storage limits/);
  stream.buffer.complete();
  stream.sink.push([videoSegment(3)]);
  assert.throws(() => stream.sink.push([videoSegment(4)]), /storage limits/);
  stream.sink.stop();
  stream.source.audioBuffer.complete();
  assert.deepEqual(stream.buffer.operations, [['append', 1]]);
  assert.equal(stream.errors.length, 0);
});

test('drains a bounded final queue when the other track ends earlier', () => {
  for (const shorterAudio of [false, true]) {
    const stream = setup(true);
    const audio = stream.source.audioBuffer;
    stream.source.open();
    stream.sink.push([
      videoSegment(1, true),
      audioSegment(2, true),
      videoSegment(3),
      audioSegment(4)
    ]);
    stream.buffer.complete();
    audio.complete();
    stream.buffer.ranges = [[0, shorterAudio ? 20 : 1]];
    stream.buffer.complete();
    audio.ranges = [[0, shorterAudio ? 1 : 20]];
    audio.complete();
    const longer = shorterAudio ? stream.buffer : audio;
    const segment = shorterAudio ? videoSegment : audioSegment;
    stream.video.currentTime = 1;
    stream.sink.push([segment(5), segment(6)]);
    assert.equal(longer.updating, false);
    stream.sink.finish();
    assert.equal(longer.updating, true);
    assert.deepEqual(longer.operations.at(-1), ['append', 5]);
    longer.complete();
    assert.deepEqual(longer.operations.at(-1), ['append', 6]);
    longer.complete();
    assert.equal(stream.source.readyState, 'ended');
    assert.equal(stream.ended, 0);
    stream.video.dispatchEvent(new Event('ended'));
    assert.equal(stream.ended, 1);
    assert.deepEqual(stream.errors, []);
  }
});

test('uses final track intersection after endOfStream without skipping unconfirmed gaps', () => {
  for (const shorterAudio of [false, true]) {
    for (const confirmed of [false, true]) {
      const stream = setup(true);
      const audio = stream.source.audioBuffer;
      stream.source.open();
      const videoMetadata = {
        randomAccessTime: shorterAudio ? 3 : 0,
        startsRun: shorterAudio ? confirmed : true
      };
      const audioMetadata = {
        randomAccessTime: shorterAudio ? 0 : 3,
        startsRun: shorterAudio ? true : confirmed
      };
      stream.sink.push([
        videoSegment(1, true),
        audioSegment(2, true),
        videoSegment(3, false, videoMetadata),
        audioSegment(4, false, audioMetadata)
      ]);
      stream.buffer.complete();
      audio.complete();
      stream.buffer.ranges = shorterAudio
        ? [
            [0, 1],
            [3, 5]
          ]
        : [[0, 1]];
      stream.buffer.complete();
      audio.ranges = shorterAudio
        ? [[0, 1]]
        : [
            [0, 1],
            [3, 5]
          ];
      audio.complete();
      stream.video.currentTime = 1;
      stream.video.dispatchEvent(new Event('waiting'));
      assert.equal(stream.video.currentTime, 1);
      stream.sink.finish();
      assert.equal(stream.source.readyState, 'ended');
      assert.equal(stream.video.currentTime, confirmed ? 3 : 1);
      stream.sink.stop();
    }
  }
});

test('allocates all selected buffers before appending any initialization', () => {
  for (const opensFirst of [false, true]) {
    const stream = setup(true);
    if (opensFirst) stream.source.open();
    stream.sink.push([videoSegment(1, true), videoSegment(3)]);
    if (!opensFirst) stream.source.open();
    assert.deepEqual(stream.source.allocations, []);
    assert.deepEqual(stream.buffer.operations, []);
    stream.sink.push([audioSegment(2, true), audioSegment(4)]);
    assert.deepEqual(stream.source.allocations, [mime, audioMime]);
    assert.deepEqual(stream.buffer.operations, [['append', 1]]);
    stream.buffer.complete();
    assert.deepEqual(stream.source.audioBuffer.operations, [['append', 2]]);
    stream.source.audioBuffer.complete();
    stream.buffer.complete();
    stream.source.audioBuffer.complete();
    assert.deepEqual(stream.errors, []);
    stream.sink.stop();
  }
});

test('does not append partially initialized tracks if allocation fails', () => {
  const stream = setup(true);
  stream.source.rejectAudioAllocation = true;
  stream.source.open();
  stream.sink.push([videoSegment(1, true), audioSegment(2, true)]);
  assert.deepEqual(stream.source.allocations, [mime]);
  assert.deepEqual(stream.buffer.operations, []);
  assert.deepEqual(stream.source.audioBuffer.operations, []);
  assert.equal(stream.errors.length, 1);
  assert.equal(stream.errors[0].name, 'QuotaExceededError');
  assert.equal(stream.video.src, undefined);
  stream.buffer.dispatchEvent(new Event('error'));
  assert.equal(stream.errors.length, 1);
});

test('rejects incomplete initialization at finish instead of waiting indefinitely', () => {
  const stream = setup(true);
  stream.source.open();
  stream.sink.push([videoSegment(1, true)]);
  stream.sink.finish();
  assert.match(stream.errors[0].message, /initialization for a selected track/);
  assert.deepEqual(stream.source.allocations, []);
  assert.deepEqual(stream.buffer.operations, []);
});
