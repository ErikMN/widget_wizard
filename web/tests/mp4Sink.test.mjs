import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createMp4Sink;
before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true } });
  ({ createMp4Sink } = await server.ssrLoadModule('/src/components/player/native/mp4/mp4Sink.ts'));
});
after(async () => server?.close());

const mime = 'video/mp4; codecs="avc1.640029"';
const other = 'video/mp4; codecs="avc1.42c00a"';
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
  buffered = {
    get length() { return this.owner.ranges.length; },
    owner: this,
    start: (i) => this.ranges[i][0],
    end: (i) => this.ranges[i][1]
  };
  update(operation) {
    assert.equal(this.updating, false);
    this.updating = true;
    this.operations.push(operation);
  }
  appendBuffer(bytes) {
    if (this.quotaFailures > 0) {
      this.quotaFailures--;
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
  static isTypeSupported(type) { return type === mime || type === other; }
  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('sourceopen'));
  }
  addSourceBuffer(type) {
    assert.ok(TestSource.isTypeSupported(type));
    return this.buffer;
  }
  endOfStream() {
    assert.equal(this.buffer.updating, false);
    this.readyState = 'ended';
  }
}
class TestVideo extends EventTarget {
  currentTime = 0;
  ended = false;
  pause() {}
  load() {}
  removeAttribute() { this.src = undefined; }
}
const segment = (value, initialization = false, type = mime, metadata = {}) => ({
  mime: type, initialization, bytes: Uint8Array.of(value), ...metadata
});
const setup = () => {
  let source;
  let revoked = 0;
  let ended = 0;
  const errors = [];
  const video = new TestVideo();
  globalThis.MediaSource = TestSource;
  URL.createObjectURL = (value) => { source = value; return 'blob:test'; };
  URL.revokeObjectURL = () => { revoked++; };
  const sink = createMp4Sink(video, () => { ended++; }, (error) => errors.push(error));
  return { sink, video, source, buffer: source.buffer, errors,
    get revoked() { return revoked; }, get ended() { return ended; } };
};

test('serializes appends and codec changes and waits for playback to end', () => {
  const stream = setup();
  stream.sink.push([segment(1, true), segment(2), segment(3, true, other), segment(4, false, other)]);
  stream.sink.finish();
  assert.deepEqual(stream.buffer.operations, []);
  stream.source.open();
  assert.deepEqual(stream.buffer.operations, [['append', 1]]);
  stream.buffer.complete();
  stream.buffer.complete();
  stream.buffer.complete();
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [
    ['append', 1], ['append', 2], ['type', other], ['append', 3], ['append', 4]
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
  assert.throws(() => stream.sink.push(Array.from({ length: 513 }, () => segment(1, true))), /storage limits/);
  assert.throws(() => stream.sink.push([{ ...segment(1, true), bytes: new Uint8Array(64 * 1024 * 1024 + 1) }]), /storage limits/);
  stream.sink.push([segment(2, true)]);
  stream.source.open();
  assert.deepEqual(stream.buffer.operations, [['append', 2]]);
  stream.sink.stop();
});

test('evicts only through an appended IDR behind the playhead', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 0 }),
    segment(3, false, mime, { randomAccessTime: 5 })]);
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
    ['append', 1], ['append', 2], ['append', 3], ['remove', 0, 5 - 1 / 90000], ['append', 4]
  ]);
  stream.sink.stop();
});

test('does not evict a long GOP when its next IDR is unplayed', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 0 })]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 35]];
  stream.buffer.keyframes = [0, 30];
  stream.buffer.complete();
  stream.video.currentTime = 26;
  stream.sink.push([segment(3)]);
  assert.deepEqual(stream.buffer.operations, [['append', 1], ['append', 2], ['append', 3]]);
  stream.sink.stop();
});

test('retries a quota-limited append only through a played IDR', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 10 })]);
  stream.buffer.complete();
  stream.buffer.ranges = [[6, 20]];
  stream.buffer.keyframes = [10, 20];
  stream.buffer.complete();
  stream.video.currentTime = 15;
  stream.buffer.quotaFailures = 1;
  stream.sink.push([segment(3)]);
  stream.buffer.complete();
  assert.deepEqual(stream.buffer.operations, [['append', 1], ['append', 2], ['remove', 0, 10 - 1 / 90000], ['append', 3]]);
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
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 0, startsRun: true }),
    segment(3, true), segment(4, false, mime, { randomAccessTime: 20, startsRun: true })]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 1]];
  stream.buffer.complete();
  stream.video.dispatchEvent(new Event('playing'));
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 1], [20, 20.04]];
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
  stream.buffer.ranges = [[0, 1], [20, 20.04]];
  stream.video.currentTime = 1;
  stream.buffer.complete();
  stream.video.dispatchEvent(new Event('waiting'));
  assert.equal(stream.video.currentTime, 1);
  assert.deepEqual(stream.buffer.operations, [['append', 1], ['append', 2], ['append', 3]]);
  stream.sink.stop();
});

test('starts at a positive first presentation time without changing media timestamps', () => {
  const stream = setup();
  stream.source.open();
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 2, startsRun: true })]);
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
  stream.sink.push([segment(1, true), segment(2, false, mime, { randomAccessTime: 5 })]);
  stream.buffer.complete();
  stream.buffer.ranges = [[0, 10]];
  stream.buffer.complete();
  /* The browser has reclaimed the earlier GOP independently. */
  stream.buffer.ranges = [[8, 25]];
  stream.buffer.keyframes = [8, 25];
  stream.video.currentTime = 20;
  stream.sink.push([segment(3)]);
  assert.deepEqual(stream.buffer.operations, [['append', 1], ['append', 2], ['append', 3]]);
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
