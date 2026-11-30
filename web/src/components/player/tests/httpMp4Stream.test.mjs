import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let startHttpMp4Stream;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ startHttpMp4Stream } = await server.ssrLoadModule(
    '/src/components/player/native/httpMp4Stream.ts'
  ));
});

after(async () => {
  await server?.close();
});

const mime = 'video/mp4; codecs="avc1.640029"';
const av1Mime = 'video/mp4; codecs="av01.0.08M.08"';
const originals = {
  fetch: globalThis.fetch,
  MediaSource: globalThis.MediaSource,
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL
};

class TestBuffer extends EventTarget {
  ranges = [];
  operations = [];
  updating = false;
  complete = true;
  quotaFailures = 0;
  removalEnd;
  buffered = {
    get length() {
      return this.owner.ranges.length;
    },
    owner: this,
    start: (index) => this.ranges[index][0],
    end: (index) => this.ranges[index][1]
  };

  update(operation) {
    assert.equal(this.updating, false);
    this.updating = true;
    this.operations.push(operation);
    if (this.complete) {
      queueMicrotask(() => this.finish());
    }
  }

  finish() {
    this.updating = false;
    this.dispatchEvent(new Event('updateend'));
  }

  appendBuffer(bytes) {
    if (this.quotaFailures > 0) {
      this.quotaFailures--;
      throw new DOMException('Buffer full', 'QuotaExceededError');
    }
    this.update(['append', ...bytes]);
  }

  remove(start, end) {
    this.update(['remove', start, end]);
    const remainingStart = this.removalEnd ?? end;
    this.ranges = this.ranges
      .filter((range) => range[1] > remainingStart)
      .map(([start, end]) => [Math.max(start, remainingStart), end]);
  }
}

class TestMediaSource extends EventTarget {
  buffer = new TestBuffer();

  static isTypeSupported(type) {
    return type === mime || type === av1Mime;
  }

  addSourceBuffer(type) {
    assert.ok(TestMediaSource.isTypeSupported(type));
    this.mime = type;
    return this.buffer;
  }
}

class TestVideo extends EventTarget {
  currentTime = 0;
  paused = false;
  loaded = false;

  pause() {
    this.paused = true;
  }

  removeAttribute(name) {
    assert.equal(name, 'src');
    this.src = undefined;
  }

  load() {
    this.loaded = true;
  }
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('Expected stream operation did not complete');
}

function setup({
  contentType = mime,
  status = 200,
  open = true,
  rejectFetch = false
} = {}) {
  let source;
  let revoked = 0;
  const endReports = [];
  const endStates = [];
  let request;
  let streamController;
  const body = new ReadableStream({
    start(controller) {
      streamController = controller;
    }
  });
  const video = new TestVideo();
  globalThis.MediaSource = TestMediaSource;
  globalThis.fetch = async (src, options) => {
    request = { src, ...options };
    if (rejectFetch) throw new TypeError('Connection failed');
    options.signal.addEventListener('abort', () => {
      streamController.error(options.signal.reason);
    });
    return new Response(body, {
      status,
      headers: { 'Content-Type': contentType }
    });
  };
  URL.createObjectURL = (value) => {
    source = value;
    if (open) {
      queueMicrotask(() => source.dispatchEvent(new Event('sourceopen')));
    }
    return 'blob:test';
  };
  URL.revokeObjectURL = (url) => {
    assert.equal(url, 'blob:test');
    revoked++;
  };
  const received = [];
  const advertised = [];
  const stop = startHttpMp4Stream(
    video,
    'https://camera/stream',
    (retry) => {
      endStates.push({
        aborted: request.signal.aborted,
        src: video.src,
        locked: body.locked
      });
      endReports.push(retry);
    },
    {
      onMime: (value) => advertised.push(value),
      onBytes: (value) => received.push(value)
    }
  );

  return {
    stop,
    video,
    body,
    received,
    advertised,
    get source() {
      return source;
    },
    get request() {
      return request;
    },
    get revoked() {
      return revoked;
    },
    get ended() {
      return endReports.length;
    },
    endReports,
    endStates,
    push: (...bytes) => streamController.enqueue(Uint8Array.from(bytes)),
    finish: () => streamController.close(),
    fail: () => streamController.error(new Error('Connection lost'))
  };
}

afterEach(() => {
  globalThis.fetch = originals.fetch;
  globalThis.MediaSource = originals.MediaSource;
  URL.createObjectURL = originals.createObjectURL;
  URL.revokeObjectURL = originals.revokeObjectURL;
});

test('appends HTTP media in order and releases resources before reporting EOF', async () => {
  const stream = setup();
  stream.push(1, 2);
  stream.push(3, 4);
  stream.finish();
  await until(() => stream.ended === 1);
  assert.equal(stream.request.credentials, 'include');
  assert.deepEqual(stream.source.buffer.operations, [
    ['append', 1, 2],
    ['append', 3, 4]
  ]);
  assert.deepEqual(stream.endStates, [
    { aborted: true, src: undefined, locked: false }
  ]);
  assert.equal(stream.video.paused, true);
  assert.equal(stream.video.loaded, true);
  assert.deepEqual(stream.endReports, [true]);
  assert.equal(stream.body.locked, false);
  assert.equal(stream.revoked, 1);
  stream.stop();
  assert.equal(stream.video.src, undefined);
  assert.equal(stream.revoked, 1);
});

test('stopping before MediaSource opens revokes the URL and cancels the request', async () => {
  const stream = setup({ open: false });
  await until(() => stream.video.src === 'blob:test');
  stream.stop();
  stream.stop();
  await until(() => !stream.body.locked);
  stream.source.dispatchEvent(new Event('sourceopen'));
  assert.equal(stream.request.signal.aborted, true);
  assert.equal(stream.video.src, undefined);
  assert.equal(stream.revoked, 1);
  assert.equal(stream.ended, 0);
});

test('stopping during an append does not start another append or retry', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.source.buffer.complete = false;
  stream.push(1);
  stream.push(2);
  await until(() => stream.source.buffer.updating);
  stream.stop();
  await until(() => !stream.body.locked);
  stream.source.buffer.finish();
  assert.deepEqual(stream.source.buffer.operations, [['append', 1]]);
  assert.equal(stream.ended, 0);
});

test('rejects unsuccessful and unsupported responses without retrying', async () => {
  for (const options of [
    { status: 401 },
    { contentType: 'text/html' },
    { contentType: 'video/mp4; codecs="unsupported"' }
  ]) {
    const stream = setup(options);
    await until(() => stream.request.signal.aborted);
    assert.equal(stream.source, undefined);
    assert.deepEqual(stream.endReports, [false]);
    assert.equal(stream.body.locked, false);
  }
});

test('signals a connection failure once and releases the stream', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.fail();
  await until(() => stream.ended === 1 && !stream.body.locked);
  assert.equal(stream.request.signal.aborted, true);
  assert.equal(stream.video.src, undefined);
  assert.deepEqual(stream.endReports, [true]);
  stream.stop();
  assert.equal(stream.ended, 1);
});

test('waits for playback to advance and removes old buffered media', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.source.buffer.ranges = [[0, 25]];
  stream.push(1);
  await until(() => stream.source.buffer.operations.length === 1);
  stream.push(2);
  assert.deepEqual(stream.source.buffer.operations, [['append', 1]]);
  stream.video.currentTime = 15;
  stream.video.dispatchEvent(new Event('timeupdate'));
  await until(() => stream.source.buffer.operations.length === 3);
  assert.deepEqual(stream.source.buffer.operations, [
    ['append', 1],
    ['remove', 0, 5],
    ['append', 2]
  ]);
  stream.stop();
  await until(() => !stream.body.locked);
});

test('throttles reads using the total buffered duration across gaps', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.complete = false;
    stream.push(1);
    await until(() => stream.source.buffer.updating);

    stream.source.buffer.ranges = [
      [0, 4],
      [8, 16]
    ];
    stream.push(2);
    stream.source.buffer.finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stream.source.buffer.operations, [['append', 1]]);

    stream.video.currentTime = 2;
    stream.video.dispatchEvent(new Event('timeupdate'));
    await until(() => stream.source.buffer.operations.length === 2);
    assert.deepEqual(stream.source.buffer.operations, [
      ['append', 1],
      ['append', 2]
    ]);
  } finally {
    stream.stop();
    await until(() => !stream.body.locked);
  }
});

test('stopping while throttled before a future range cancels the read loop', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.complete = false;
    stream.push(1);
    await until(() => stream.source.buffer.updating);

    stream.source.buffer.ranges = [[5, 16]];
    stream.push(2);
    stream.source.buffer.finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(stream.source.buffer.operations, [['append', 1]]);

    stream.stop();
    await until(() => !stream.body.locked);
    stream.video.currentTime = 8;
    stream.video.dispatchEvent(new Event('timeupdate'));
    assert.deepEqual(stream.source.buffer.operations, [['append', 1]]);
    assert.deepEqual(stream.endReports, []);
  } finally {
    stream.stop();
    await until(() => !stream.body.locked);
  }
});

test('does not count played ranges or gaps toward the read limit', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.complete = false;
    stream.push(1);
    await until(() => stream.source.buffer.updating);

    stream.video.currentTime = 8;
    stream.source.buffer.ranges = [
      [0, 4],
      [6, 10],
      [20, 27]
    ];
    stream.push(2);
    stream.source.buffer.finish();
    await until(() => stream.source.buffer.operations.length === 2);
    assert.deepEqual(stream.source.buffer.operations, [
      ['append', 1],
      ['append', 2]
    ]);
  } finally {
    stream.stop();
    await until(() => !stream.body.locked);
  }
});

test('reclaims older played media and retries a quota-limited append once', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.video.currentTime = 15;
  stream.source.buffer.ranges = [[5, 20]];
  stream.source.buffer.quotaFailures = 1;
  stream.push(1);
  await until(() => stream.source.buffer.operations.length === 2);
  assert.deepEqual(stream.source.buffer.operations, [
    ['remove', 0, 10],
    ['append', 1]
  ]);
  assert.equal(stream.ended, 0);
  stream.stop();
  await until(() => !stream.body.locked);
});

test('reports quota exhaustion without retrying the connection', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.video.currentTime = 15;
  stream.source.buffer.ranges = [[5, 20]];
  stream.source.buffer.quotaFailures = 2;
  stream.push(1);
  await until(() => stream.ended === 1 && !stream.body.locked);
  assert.deepEqual(stream.source.buffer.operations, [['remove', 0, 10]]);
  assert.deepEqual(stream.endReports, [false]);
  assert.equal(stream.video.src, undefined);
});

test('does not remove unplayed media when quota is exhausted', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.source.buffer.ranges = [[0, 4]];
  stream.source.buffer.quotaFailures = 1;
  stream.push(1);
  await until(() => stream.ended === 1 && !stream.body.locked);
  assert.deepEqual(stream.source.buffer.operations, []);
  assert.deepEqual(stream.endReports, [false]);
});

test('reports a decoding error once without retrying', async () => {
  const stream = setup();
  await until(() => stream.revoked === 1);
  stream.video.dispatchEvent(new Event('error'));
  stream.video.dispatchEvent(new Event('error'));
  await until(() => stream.ended === 1 && !stream.body.locked);
  assert.deepEqual(stream.endReports, [false]);
  assert.equal(stream.video.src, undefined);
});

test('uses the AV1 response MIME type with the same MP4 stream helper', async () => {
  const stream = setup({ contentType: av1Mime });
  stream.push(1, 2);
  stream.finish();
  await until(() => stream.ended === 1);
  assert.equal(stream.source.mime, av1Mime);
  assert.deepEqual(stream.source.buffer.operations, [['append', 1, 2]]);
  assert.deepEqual(stream.endReports, [true]);
  stream.stop();
});

test('reports initial connection failure as retryable', async () => {
  const stream = setup({ rejectFetch: true });
  await until(() => stream.ended === 1);
  assert.deepEqual(stream.endReports, [true]);
  assert.equal(stream.request.signal.aborted, true);
  assert.equal(stream.source, undefined);
});

test('bounds stalled HTTP MP4 playback and releases the pending read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = setup();
  await until(() => stream.revoked === 1);
  t.mock.timers.tick(20000);
  stream.video.currentTime = 1;
  stream.video.dispatchEvent(new Event('timeupdate'));
  t.mock.timers.tick(29999);
  assert.equal(stream.ended, 0);
  stream.video.dispatchEvent(new Event('timeupdate'));
  t.mock.timers.tick(1);
  await until(() => !stream.body.locked);
  assert.deepEqual(stream.endReports, [true]);
  assert.equal(stream.request.signal.aborted, true);
  t.mock.timers.tick(60000);
  assert.equal(stream.ended, 1);
});

test('times out stalled MediaSource initialization and cancels pending reads', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = setup({ open: false });
  await until(() => stream.video.src === 'blob:test');
  t.mock.timers.tick(30000);
  await until(() => !stream.body.locked);
  assert.deepEqual(stream.endReports, [true]);
  assert.equal(stream.revoked, 1);
});

test('cancels the progress deadline on stop and normal completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = setup();
  await until(() => stopped.revoked === 1);
  stopped.stop();
  await until(() => !stopped.body.locked);
  t.mock.timers.tick(60000);
  assert.deepEqual(stopped.endReports, []);

  const completed = setup();
  completed.finish();
  await until(() => completed.ended === 1);
  t.mock.timers.tick(60000);
  completed.video.dispatchEvent(new Event('error'));
  completed.source.dispatchEvent(new Event('sourceclose'));
  assert.deepEqual(completed.endReports, [true]);
  completed.stop();
});

test('reports actual HTTP media type and counts consumed chunks once', async () => {
  const stream = setup({ contentType: av1Mime });
  try {
    stream.push(1, 2, 3);
    await until(() => stream.source?.buffer.operations.length === 1);
    assert.deepEqual(stream.advertised, [av1Mime]);
    assert.deepEqual(stream.received, [3]);
  } finally {
    stream.stop();
  }
});

test('terminates cleanly on HTTP EOF even when buffered media remains', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.ranges = [[0, 4]];
    stream.finish();
    await until(() => stream.ended === 1);
    assert.deepEqual(stream.endStates, [
      { aborted: true, src: undefined, locked: false }
    ]);
    assert.deepEqual(stream.endReports, [true]);
    stream.video.dispatchEvent(new Event('error'));
    stream.source.dispatchEvent(new Event('sourceclose'));
    assert.equal(stream.ended, 1);
  } finally {
    stream.stop();
  }
});

test('fails without appending if normal removal reaches the current playback range', async (t) => {
  t.mock.method(console, 'error', () => {});
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.ranges = [[0, 25]];
    stream.push(1);
    await until(() => stream.source.buffer.operations.length === 1);
    stream.push(2);
    stream.source.buffer.removalEnd = 16;
    stream.video.currentTime = 15;
    stream.video.dispatchEvent(new Event('timeupdate'));
    await until(() => stream.ended === 1 && !stream.body.locked);
    assert.deepEqual(stream.source.buffer.operations, [
      ['append', 1],
      ['remove', 0, 5]
    ]);
    assert.deepEqual(stream.endReports, [false]);
    assert.equal(stream.video.src, undefined);
  } finally {
    stream.stop();
  }
});

test('does not retry an append after quota removal reaches the playhead', async (t) => {
  t.mock.method(console, 'error', () => {});
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.video.currentTime = 15;
    stream.source.buffer.ranges = [[5, 20]];
    stream.source.buffer.quotaFailures = 1;
    stream.source.buffer.removalEnd = 20;
    stream.push(1);
    await until(() => stream.ended === 1 && !stream.body.locked);
    assert.deepEqual(stream.source.buffer.operations, [['remove', 0, 10]]);
    assert.deepEqual(stream.endReports, [false]);
    assert.equal(stream.video.src, undefined);
  } finally {
    stream.stop();
  }
});

test('does not mistake natural playback progress during removal for lost media', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.ranges = [[0, 25]];
    stream.push(1);
    await until(() => stream.source.buffer.operations.length === 1);
    stream.source.buffer.complete = false;
    stream.push(2);
    stream.video.currentTime = 15;
    stream.video.dispatchEvent(new Event('timeupdate'));
    await until(() => stream.source.buffer.operations.length === 2);
    stream.video.currentTime = 25;
    stream.source.buffer.finish();
    await until(() => stream.source.buffer.operations.length === 3);
    assert.deepEqual(stream.source.buffer.operations[2], ['append', 2]);
    assert.equal(stream.ended, 0);
  } finally {
    stream.stop();
    await until(() => !stream.body.locked);
  }
});

test('stopping during removal prevents another append and completion callback', async () => {
  const stream = setup();
  try {
    await until(() => stream.revoked === 1);
    stream.source.buffer.ranges = [[0, 25]];
    stream.push(1);
    await until(() => stream.source.buffer.operations.length === 1);
    stream.source.buffer.complete = false;
    stream.push(2);
    stream.video.currentTime = 15;
    stream.video.dispatchEvent(new Event('timeupdate'));
    await until(() => stream.source.buffer.operations.length === 2);
    stream.stop();
    stream.source.buffer.finish();
    await until(() => !stream.body.locked);
    assert.deepEqual(stream.source.buffer.operations, [
      ['append', 1],
      ['remove', 0, 5]
    ]);
    assert.deepEqual(stream.endReports, []);
  } finally {
    stream.stop();
  }
});
