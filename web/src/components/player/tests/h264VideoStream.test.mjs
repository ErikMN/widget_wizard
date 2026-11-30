import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let startH264VideoStream;
let RtspParser;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp';
  ({ startH264VideoStream } = await server.ssrLoadModule(
    base + '/h264/h264VideoStream.ts'
  ));
  ({ RtspParser } = await server.ssrLoadModule(base + '/rtspMessage.ts'));
});
after(async () => server?.close());

const originals = {
  MediaSource: globalThis.MediaSource,
  WebSocket: globalThis.WebSocket,
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL
};
const stops = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  globalThis.MediaSource = originals.MediaSource;
  globalThis.WebSocket = originals.WebSocket;
  URL.createObjectURL = originals.createObjectURL;
  URL.revokeObjectURL = originals.revokeObjectURL;
});

class TestSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = TestSocket.CONNECTING;
  sent = [];
  open() {
    this.readyState = TestSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  close() {
    this.readyState = TestSocket.CLOSED;
  }
  send(data) {
    this.sent.push(...new RtspParser().parse(data));
  }
  message(data) {
    this.dispatchEvent(new MessageEvent('message', { data: data.buffer }));
  }
}
class TestBuffer extends EventTarget {
  updating = false;
  chunks = [];
  buffered = { length: 0 };
  appendBuffer(bytes) {
    assert.equal(this.updating, false);
    this.updating = true;
    this.chunks.push(bytes);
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
  static isTypeSupported(type) {
    return (
      type.startsWith('video/mp4; codecs="avc1.') ||
      type === 'audio/mp4; codecs="mp4a.40.2"'
    );
  }
  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('sourceopen'));
  }
  addSourceBuffer(type) {
    if (this.buffer.chunks.length || this.audioBuffer.chunks.length) {
      throw new DOMException(
        'Cannot allocate after initialization',
        'QuotaExceededError'
      );
    }
    this.allocations.push(type);
    if (type.startsWith('audio/')) {
      this.audioMime = type;
      return this.audioBuffer;
    }
    this.mime = type;
    return this.buffer;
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
const urls = {
  url: 'rtsp://camera/axis-media/media.amp',
  websocketUrl: 'wss://camera/rtsp-over-websocket',
  tokenUrl: 'https://camera/axis-cgi/rtspwssession.cgi'
};
const setup = (
  audio = false,
  recording = false,
  offset = 0,
  sourceType = TestSource,
  autoRetry = false
) => {
  let socket;
  let source;
  const ended = [];
  const clocks = [];
  const metrics = [];
  const audioSelections = [];
  const video = new TestVideo();
  globalThis.WebSocket = class extends TestSocket {
    constructor() {
      super();
      socket = this;
    }
  };
  globalThis.MediaSource = sourceType;
  URL.createObjectURL = (value) => {
    source = value;
    return 'blob:test';
  };
  URL.revokeObjectURL = () => {};
  const stop = startH264VideoStream(
    video,
    urls,
    offset,
    (retry) => ended.push(retry),
    {
      audio,
      recording,
      autoRetry,
      onRecordingClock: recording ? (clock) => clocks.push(clock) : undefined,
      onMetrics: (update) => metrics.push(update),
      onAudioSelected: (selected) => audioSelections.push(selected)
    }
  );
  stops.push(stop);
  return {
    get socket() {
      return socket;
    },
    get source() {
      return source;
    },
    video,
    ended,
    clocks,
    metrics,
    audioSelections,
    stop
  };
};
const encoder = new TextEncoder();
const reply = (socket, headers = {}, body = '') => {
  const sequence = socket.sent.at(-1).headers.get('cseq');
  const fields = { CSeq: sequence, ...headers };
  if (body) fields['Content-Length'] = encoder.encode(body).length;
  socket.message(
    encoder.encode(
      'RTSP/1.0 200 OK\r\n' +
        Object.entries(fields)
          .map(([name, value]) => name + ': ' + value + '\r\n')
          .join('') +
        '\r\n' +
        body
    )
  );
};
const describe = async (stream, audioLines = [], aggregate = true) => {
  const { socket } = stream;
  socket.open();
  await new Promise((resolve) => setImmediate(resolve));
  reply(socket);
  reply(
    socket,
    { 'Content-Type': 'application/sdp' },
    [
      'v=0',
      ...(aggregate ? ['a=control:*'] : []),
      'm=video 0 RTP/AVP 96',
      'a=control:video',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 packetization-mode=1',
      ...audioLines
    ].join('\r\n')
  );
};
const aacDescription = (legacyAudio = false) => [
  'm=audio 0 RTP/AVP 97',
  'a=control:audio',
  legacyAudio
    ? 'a=rtpmap:97 mpeg4-generic/16000/1'
    : 'a=rtpmap:97 MPEG4-GENERIC/48000/1',
  legacyAudio
    ? 'a=fmtp:97 profile-level-id=15; mode=AAC-hbr;config=1408; ' +
      'SizeLength=13; IndexLength=3;IndexDeltaLength=3; Profile=1; bitrate=64000;'
    : 'a=fmtp:97 streamtype=5;profile-level-id=2;mode=AAC-hbr;config=1188;' +
      'sizelength=13;indexlength=3;indexdeltalength=3'
];
const finishSetup = (stream, audio, headers = {}) => {
  const { socket } = stream;
  reply(socket, {
    Session: 'session',
    Transport: 'RTP/AVP/TCP;unicast;interleaved=2-3'
  });
  if (audio) {
    assert.equal(socket.sent.at(-1).method, 'SETUP');
    reply(socket, {
      Session: 'session',
      Transport: 'RTP/AVP/TCP;unicast;interleaved=6-7'
    });
  }
  assert.equal(socket.sent.at(-1).method, 'PLAY');
  stream.source.open();
  reply(socket, headers);
};
const play = async (
  stream,
  audio = false,
  headers = {},
  legacyAudio = false
) => {
  await describe(stream, audio ? aacDescription(legacyAudio) : []);
  finishSetup(stream, audio, headers);
};
const interleave = (channel, payload) => {
  const data = new Uint8Array(payload.length + 4);
  data.set([36, channel]);
  new DataView(data.buffer).setUint16(2, payload.length);
  data.set(payload, 4);
  return data;
};
/* Two real progressive pictures, as in the access-unit regression tests. */
const pictures = [
  [
    'CRA=',
    'Z0LACtolsBEAAAMAAQAAAwAUjxImoA==',
    'aM4PyA==',
    'ZYiEOhGKAAIY8cAAQPY4AAh5SeA=',
    'ZWIhDoRigACGPHAAED2OAAIeUng='
  ],
  ['CTA=', 'QZogMpw=', 'QWaIDKc=']
];
const sendPicture = (socket, picture, timestamp, sequence, ssrc = 1) => {
  const nals = Array.isArray(picture) ? picture : pictures[picture];
  for (const [index, value] of nals.entries()) {
    const nal = Uint8Array.from(Buffer.from(value, 'base64'));
    const packet = new Uint8Array(12 + nal.length);
    const view = new DataView(packet.buffer);
    packet[0] = 0x80;
    packet[1] = 96 | (index === nals.length - 1 ? 0x80 : 0);
    view.setUint16(2, sequence++);
    view.setUint32(4, timestamp);
    view.setUint32(8, ssrc);
    packet.set(nal, 12);
    socket.message(interleave(2, packet));
  }
  return sequence;
};

test('negotiates RTP H.264 and appends initialization and media before goodbye', async () => {
  const stream = setup();
  await play(stream);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  const buffer = stream.source.buffer;
  assert.equal(buffer.chunks.length, 1);
  assert.equal(String.fromCharCode(...buffer.chunks[0].subarray(4, 8)), 'ftyp');
  buffer.complete();
  assert.equal(buffer.chunks.length, 2);
  assert.equal(String.fromCharCode(...buffer.chunks[1].subarray(4, 8)), 'moof');
  stream.socket.message(
    interleave(3, Uint8Array.of(0x81, 203, 0, 1, 0, 0, 0, 1))
  );
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.deepEqual(stream.ended, []);
  buffer.complete();
  assert.equal(stream.source.readyState, 'ended');
  stream.video.dispatchEvent(new Event('ended'));
  assert.deepEqual(stream.ended, [true]);
  assert.equal(stream.video.src, undefined);
});

test('cancels playback on source change without appending a second clock', async () => {
  const stream = setup();
  await play(stream);
  const sequence = sendPicture(stream.socket, 0, 100, 1);
  sendPicture(stream.socket, 1, 9100, sequence, 2);
  assert.deepEqual(stream.ended, [false]);
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.video.src, undefined);
  assert.deepEqual(stream.source.buffer.chunks, []);
});

test('drains known final timing at an explicit end-of-stream before goodbye', async () => {
  const stream = setup();
  await play(stream);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, ['Cw=='], 9100, sequence);
  const buffer = stream.source.buffer;
  stream.socket.message(
    interleave(3, Uint8Array.of(0x81, 203, 0, 1, 0, 0, 0, 1))
  );
  while (buffer.updating) buffer.complete();
  assert.deepEqual(
    buffer.chunks.map((chunk) => String.fromCharCode(...chunk.subarray(4, 8))),
    ['ftyp', 'moof', 'moof']
  );
  for (const [index, chunk] of buffer.chunks.slice(1).entries()) {
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    assert.equal(view.getBigUint64(60), BigInt(index * 9000));
    assert.equal(view.getUint32(88), 9000);
  }
  assert.equal(stream.source.readyState, 'ended');
  assert.deepEqual(stream.ended, []);
  stream.video.dispatchEvent(new Event('ended'));
  assert.deepEqual(stream.ended, [true]);
});

test('keeps the RTSP session open after a timing error and resumes at an IDR', async () => {
  const stream = setup();
  await play(stream);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 50, sequence);
  sequence = sendPicture(stream.socket, 0, 18100, sequence);
  sequence = sendPicture(stream.socket, 1, 27100, sequence);
  sendPicture(stream.socket, 0, 36100, sequence);
  const buffer = stream.source.buffer;
  while (buffer.updating) buffer.complete();
  assert.equal(stream.socket.readyState, TestSocket.OPEN);
  assert.deepEqual(stream.ended, []);
  assert.deepEqual(
    buffer.chunks.map((chunk) => String.fromCharCode(...chunk.subarray(4, 8))),
    ['ftyp', 'moof']
  );
});

const sendAudio = (socket, timestamp, sequence, ssrc = 2, marker = true) => {
  const payload = Uint8Array.of(0, 16, 0, marker ? 16 : 32, 1, 2);
  const packet = new Uint8Array(12 + payload.length);
  const view = new DataView(packet.buffer);
  packet[0] = 0x80;
  packet[1] = 97 | (marker ? 0x80 : 0);
  view.setUint16(2, sequence);
  view.setUint32(4, timestamp);
  view.setUint32(8, ssrc);
  packet.set(payload, 12);
  socket.message(interleave(6, packet));
};
const sendReport = (socket, channel, ssrc, timestamp, fraction = 0) => {
  const packet = new Uint8Array(28);
  packet.set([0x80, 200, 0, 6]);
  const view = new DataView(packet.buffer);
  view.setUint32(4, ssrc);
  view.setUint32(8, 100);
  view.setUint32(12, fraction);
  view.setUint32(16, timestamp);
  socket.message(interleave(channel, packet));
};
const goodbye = (socket, channel, ssrc) => {
  const packet = new Uint8Array(8);
  packet.set([0x81, 203, 0, 1]);
  new DataView(packet.buffer).setUint32(4, ssrc);
  socket.message(interleave(channel, packet));
};
const drain = (source) => {
  while (source.buffer.updating || source.audioBuffer.updating) {
    if (source.buffer.updating) source.buffer.complete();
    else source.audioBuffer.complete();
  }
};
const decodeTimes = (buffer) =>
  buffer.chunks
    .slice(1)
    .map((chunk) =>
      new DataView(
        chunk.buffer,
        chunk.byteOffset,
        chunk.byteLength
      ).getBigUint64(60)
    );

test('negotiates separate AAC and AVC tracks and waits for matching sender reports', async () => {
  const stream = setup(true);
  await play(stream, true);
  assert.deepEqual(stream.audioSelections, [true]);
  assert.deepEqual(
    stream.socket.sent.map((message) => message.method),
    ['OPTIONS', 'DESCRIBE', 'SETUP', 'SETUP', 'PLAY']
  );
  sendReport(stream.socket, 7, 2, 42, 0x40000000);
  sendAudio(stream.socket, 42, 1);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  assert.deepEqual(stream.source.buffer.chunks, []);
  assert.deepEqual(stream.source.audioBuffer.chunks, []);
  sendReport(stream.socket, 3, 9, 100);
  assert.deepEqual(stream.source.buffer.chunks, []);
  sendReport(stream.socket, 3, 1, 100);
  drain(stream.source);
  assert.equal(stream.source.audioMime, 'audio/mp4; codecs="mp4a.40.2"');
  assert.deepEqual(stream.source.allocations, [
    stream.source.mime,
    stream.source.audioMime
  ]);
  assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
  assert.deepEqual(decodeTimes(stream.source.audioBuffer), [12000n]);
  assert.deepEqual(stream.ended, []);
});

test('keeps the session until both selected sources say goodbye', async () => {
  for (const audioFirst of [true, false]) {
    const stream = setup(true);
    await play(stream, true);
    sendReport(stream.socket, 3, 1, 100);
    sendReport(stream.socket, 7, 2, 42);
    sendAudio(stream.socket, 42, 1);
    let sequence = sendPicture(stream.socket, 0, 100, 1);
    sequence = sendPicture(stream.socket, 1, 9100, sequence);
    goodbye(stream.socket, 7, 9);
    assert.equal(stream.socket.readyState, TestSocket.OPEN);
    if (audioFirst) {
      goodbye(stream.socket, 7, 2);
      assert.equal(stream.socket.readyState, TestSocket.OPEN);
      sendPicture(stream.socket, ['Cw=='], 9100, sequence);
      goodbye(stream.socket, 3, 1);
    } else {
      sendPicture(stream.socket, ['Cw=='], 9100, sequence);
      goodbye(stream.socket, 3, 1);
      assert.equal(stream.socket.readyState, TestSocket.OPEN);
      sendAudio(stream.socket, 1066, 2);
      goodbye(stream.socket, 7, 2);
    }
    assert.equal(stream.socket.readyState, TestSocket.CLOSED);
    drain(stream.source);
    assert.deepEqual(decodeTimes(stream.source.buffer), [0n, 9000n]);
    assert.deepEqual(
      decodeTimes(stream.source.audioBuffer),
      audioFirst ? [0n] : [0n, 1024n]
    );
    assert.equal(stream.source.readyState, 'ended');
    stream.video.dispatchEvent(new Event('ended'));
    assert.deepEqual(stream.ended, [true]);
  }
});

test('rejects a changed audio source even before an access unit is complete', async () => {
  const stream = setup(true);
  await play(stream, true);
  sendAudio(stream.socket, 42, 1, 2, false);
  sendAudio(stream.socket, 42, 2, 3);
  assert.deepEqual(stream.ended, [false]);
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.video.src, undefined);
});

test('plays video when requested audio is absent or cannot be selected', async () => {
  class VideoOnlySource extends TestSource {
    static isTypeSupported(type) {
      return type.startsWith('video/mp4;');
    }
  }
  for (const [audio, lines, aggregate, sourceType] of [
    [true, [], true, TestSource],
    [true, ['m=audio 0 RTP/AVP 0', 'a=control:audio'], true, TestSource],
    [
      true,
      aacDescription().map((line) =>
        line.replace('config=1188', 'config=invalid')
      ),
      true,
      TestSource
    ],
    [true, aacDescription(), true, VideoOnlySource],
    [true, aacDescription(), false, TestSource],
    [false, aacDescription(), true, TestSource]
  ]) {
    const stream = setup(audio, false, 0, sourceType);
    await describe(stream, lines, aggregate);
    finishSetup(stream, false);
    assert.deepEqual(stream.audioSelections, [false]);
    assert.deepEqual(
      stream.socket.sent.map((message) => message.method),
      ['OPTIONS', 'DESCRIBE', 'SETUP', 'PLAY']
    );
    let sequence = sendPicture(stream.socket, 0, 100, 1);
    sequence = sendPicture(stream.socket, 1, 9100, sequence);
    sendPicture(stream.socket, 0, 18100, sequence);
    drain(stream.source);
    assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
    assert.equal(stream.source.audioMime, undefined);
    assert.deepEqual(stream.ended, []);
    goodbye(stream.socket, 3, 1);
    drain(stream.source);
    assert.equal(stream.source.readyState, 'ended');
    stream.video.dispatchEvent(new Event('ended'));
    assert.deepEqual(stream.ended, [true]);
    stream.stop();
  }
});

test('cancels before negotiation without creating a media sink', async () => {
  const stream = setup(true);
  stream.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.source, undefined);
  assert.deepEqual(stream.audioSelections, []);
  assert.deepEqual(stream.ended, []);
});

test('selects supported AAC after skipping an unsupported audio track', async () => {
  const stream = setup(true);
  await describe(stream, [
    'm=audio 0 RTP/AVP 0',
    'a=control:other',
    ...aacDescription()
  ]);
  finishSetup(stream, true);
  assert.deepEqual(stream.audioSelections, [true]);
  assert.equal(stream.socket.sent[3].uri, 'rtsp://camera/axis-media/audio');
  assert.deepEqual(stream.ended, []);
});

test('cancels during SETUP without creating a media sink', async () => {
  const stream = setup(true);
  await describe(stream, aacDescription());
  reply(stream.socket, {
    Session: 'session',
    Transport: 'RTP/AVP/TCP;unicast;interleaved=2-3'
  });
  assert.equal(stream.socket.sent.at(-1).method, 'SETUP');
  assert.equal(stream.source, undefined);
  stream.stop();
  assert.equal(stream.socket.sent.at(-1).method, 'TEARDOWN');
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.source, undefined);
  assert.deepEqual(stream.audioSelections, []);
  assert.deepEqual(stream.ended, []);
});

test('fails completion when selected tracks lack synchronization reports', async () => {
  const stream = setup(true);
  await play(stream, true);
  sendAudio(stream.socket, 42, 1);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  goodbye(stream.socket, 3, 1);
  goodbye(stream.socket, 7, 2);
  assert.deepEqual(stream.ended, [false]);
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.deepEqual(stream.source.buffer.chunks, []);
  assert.deepEqual(stream.source.audioBuffer.chunks, []);
});

test('retains matching sender reports while the first timed samples are still pending', async () => {
  const stream = setup(true);
  await play(stream, true);
  sendReport(stream.socket, 3, 1, 100);
  sendReport(stream.socket, 7, 2, 42);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sendAudio(stream.socket, 42, 1, 2, false);
  sendReport(stream.socket, 3, 9, 100);
  sendReport(stream.socket, 7, 9, 42);
  /* Complete the fragmented AAC access unit with its original size. */
  const packet = new Uint8Array(18);
  packet.set([0x80, 0x80 | 97]);
  const view = new DataView(packet.buffer);
  view.setUint16(2, 2);
  view.setUint32(4, 42);
  view.setUint32(8, 2);
  packet.set([0, 16, 0, 32, 3, 4], 12);
  stream.socket.message(interleave(6, packet));
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  drain(stream.source);
  assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
  assert.deepEqual(decodeTimes(stream.source.audioBuffer), [0n]);
  assert.deepEqual(stream.ended, []);
});

test('fails immediately if a selected source ends without a usable synchronization anchor', async () => {
  for (const missingSample of [true, false]) {
    const stream = setup(true);
    await play(stream, true);
    if (missingSample) {
      sendReport(stream.socket, 7, 2, 42);
      sendAudio(stream.socket, 42, 1, 2, false);
    } else {
      sendAudio(stream.socket, 42, 1);
    }
    goodbye(stream.socket, 7, 2);
    assert.deepEqual(stream.ended, [false]);
    assert.equal(stream.socket.readyState, TestSocket.CLOSED);
    assert.equal(stream.video.src, undefined);
    assert.deepEqual(stream.source.audioBuffer.chunks, []);
  }

  const stream = setup(true);
  await play(stream, true);
  sendReport(stream.socket, 3, 1, 100);
  sendPicture(stream.socket, 0, 100, 1);
  goodbye(stream.socket, 3, 1);
  assert.deepEqual(stream.ended, [false]);
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.video.src, undefined);
});

test('allows audio to end with its anchor while video is still awaiting synchronization', async () => {
  const stream = setup(true);
  await play(stream, true);
  sendReport(stream.socket, 7, 2, 42);
  sendAudio(stream.socket, 42, 1);
  goodbye(stream.socket, 7, 2);
  assert.equal(stream.socket.readyState, TestSocket.OPEN);
  assert.deepEqual(stream.ended, []);
  sendReport(stream.socket, 3, 1, 100);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, ['Cw=='], 9100, sequence);
  goodbye(stream.socket, 3, 1);
  drain(stream.source);
  assert.deepEqual(decodeTimes(stream.source.buffer), [0n, 9000n]);
  assert.deepEqual(decodeTimes(stream.source.audioBuffer), [0n]);
  assert.equal(stream.source.readyState, 'ended');
  stream.video.dispatchEvent(new Event('ended'));
  assert.deepEqual(stream.ended, [true]);
});

test('times out missing synchronization reports and cancels the session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const stream = setup(true);
  await play(stream, true);
  sendAudio(stream.socket, 42, 1);
  t.mock.timers.tick(29999);
  assert.deepEqual(stream.ended, []);
  t.mock.timers.tick(1);
  assert.deepEqual(stream.ended, [false]);
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  assert.equal(stream.video.src, undefined);
  t.mock.timers.tick(60000);
  assert.deepEqual(stream.ended, [false]);
});

const recordingHeaders = {
  Range: 'npt=8-20',
  'RTP-Info': 'url=rtsp://camera/axis-media/video;seq=1;rtptime=100'
};

test('maps the first emitted video picture to the returned recording range', async () => {
  const stream = setup(false, true, 7);
  await play(stream, false, recordingHeaders);
  assert.equal(stream.socket.sent.at(-1).headers.get('range'), 'npt=7-');
  assert.deepEqual(stream.clocks, []);
  let sequence = sendPicture(stream.socket, 0, 45100, 1);
  sequence = sendPicture(stream.socket, 1, 54100, sequence);
  sequence = sendPicture(stream.socket, 0, 63100, sequence);
  drain(stream.source);
  assert.deepEqual(stream.clocks, [
    { range: { start: 8, end: 20 }, mediaOrigin: 8.5 }
  ]);
  assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
  sendPicture(stream.socket, 1, 72100, sequence);
  drain(stream.source);
  assert.equal(stream.clocks.length, 1);
});

test('maps recording time only after synchronized media is emitted', async () => {
  const stream = setup(true, true, 7);
  await play(stream, true, recordingHeaders);
  sendReport(stream.socket, 7, 2, 42);
  sendAudio(stream.socket, 42, 1);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  assert.deepEqual(stream.clocks, []);
  sendReport(stream.socket, 3, 1, 100, 0x40000000);
  drain(stream.source);
  assert.deepEqual(decodeTimes(stream.source.buffer), [22500n]);
  assert.deepEqual(decodeTimes(stream.source.audioBuffer), [0n]);
  assert.deepEqual(stream.clocks, [
    { range: { start: 8, end: 20 }, mediaOrigin: 7.75 }
  ]);
});

test('continues playback without a recording clock when metadata is unavailable or not requested', async () => {
  for (const [recording, headers] of [
    [true, { Range: 'npt=8-20' }],
    [true, { ...recordingHeaders, Range: 'npt=now-' }],
    [false, recordingHeaders]
  ]) {
    const stream = setup(false, recording);
    await play(stream, false, headers);
    let sequence = sendPicture(stream.socket, 0, 100, 1);
    sequence = sendPicture(stream.socket, 1, 9100, sequence);
    sendPicture(stream.socket, 0, 18100, sequence);
    drain(stream.source);
    assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
    assert.deepEqual(stream.clocks, []);
    assert.deepEqual(stream.ended, []);
    stream.stop();
  }
});

test('does not request automatic replay after a recording completes', async () => {
  for (const audio of [false, true]) {
    const stream = setup(audio, true);
    await play(stream, audio, recordingHeaders);
    if (audio) {
      sendReport(stream.socket, 3, 1, 100);
      sendReport(stream.socket, 7, 2, 42);
      sendAudio(stream.socket, 42, 1);
    }
    let sequence = sendPicture(stream.socket, 0, 100, 1);
    sequence = sendPicture(stream.socket, 1, 9100, sequence);
    sendPicture(stream.socket, ['Cw=='], 9100, sequence);
    goodbye(stream.socket, 3, 1);
    if (audio) goodbye(stream.socket, 7, 2);
    drain(stream.source);
    assert.equal(stream.source.readyState, 'ended');
    stream.video.dispatchEvent(new Event('ended'));
    assert.deepEqual(stream.ended, [false]);
  }
});

test('measures complete timed video samples without counting audio or RTP packets as pictures', async () => {
  let videoOnly;
  for (const audio of [false, true]) {
    const stream = setup(audio);
    await play(stream, audio);
    if (audio) {
      sendReport(stream.socket, 3, 1, 100);
      sendReport(stream.socket, 7, 2, 42);
      sendAudio(stream.socket, 42, 1);
    }
    let sequence = sendPicture(stream.socket, 0, 100, 1);
    for (let i = 1; i <= 10; i++) {
      sequence = sendPicture(stream.socket, i % 2, 100 + i * 9000, sequence);
      if (audio) sendAudio(stream.socket, 42 + i * 1024, i + 1);
    }
    sendPicture(stream.socket, 0, 99100, sequence);
    drain(stream.source);
    assert.deepEqual(stream.metrics[0], {
      encoding: 'H.264 (avc1.42c00a)',
      videoProfile: 'Baseline',
      videoLevel: '1.0'
    });
    assert.equal(stream.metrics.at(-1).frameRate, 10);
    assert.ok(stream.metrics.at(-1).bitrate > 0);
    assert.deepEqual(stream.ended, []);
    if (audio) assert.deepEqual(stream.metrics, videoOnly);
    else videoOnly = stream.metrics;
    stream.stop();
  }
});

test('negotiates the documented VAPIX AAC description without streamtype', async () => {
  const stream = setup(true);
  await play(stream, true, {}, true);
  sendReport(stream.socket, 3, 1, 100);
  sendReport(stream.socket, 7, 2, 42, 0x40000000);
  sendAudio(stream.socket, 42, 1);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  drain(stream.source);
  assert.equal(stream.source.audioMime, 'audio/mp4; codecs="mp4a.40.2"');
  assert.deepEqual(decodeTimes(stream.source.audioBuffer), [4000n]);
  assert.deepEqual(stream.ended, []);
});

test('retries a live audio startup once without audio when valid video cannot be synchronized', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const stream = setup(true);
  await play(stream, true);
  const first = stream.socket;
  const firstSource = stream.source;
  let sequence = sendPicture(first, 0, 100, 1);
  sequence = sendPicture(first, 1, 9100, sequence);
  sendPicture(first, 0, 18100, sequence);
  assert.deepEqual(firstSource.allocations, []);
  t.mock.timers.tick(30000);
  assert.equal(first.readyState, TestSocket.CLOSED);
  assert.notEqual(stream.socket, first);
  assert.deepEqual(stream.ended, []);
  await describe(stream, aacDescription());
  assert.equal(
    new URL(stream.socket.sent[0].uri).searchParams.get('audio'),
    '0'
  );
  finishSetup(stream, false);
  assert.deepEqual(stream.audioSelections, [true, false]);
  sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  drain(stream.source);
  assert.deepEqual(decodeTimes(stream.source.buffer), [0n]);
  assert.equal(stream.source.audioMime, undefined);
  stream.stop();
  assert.equal(stream.socket.readyState, TestSocket.CLOSED);
});

test('does not retry a recording without its negotiated audio', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const stream = setup(true, true);
  await play(stream, true);
  const first = stream.socket;
  let sequence = sendPicture(first, 0, 100, 1);
  sequence = sendPicture(first, 1, 9100, sequence);
  sendPicture(first, 0, 18100, sequence);
  t.mock.timers.tick(30000);
  assert.equal(stream.socket, first);
  assert.deepEqual(stream.ended, [false]);
});

test('requests live recovery for transport interruption but not for recordings', async () => {
  for (const [recording, autoRetry, expected] of [
    [false, true, true],
    [false, false, false],
    [true, true, false]
  ]) {
    const stream = setup(false, recording, 0, TestSource, autoRetry);
    await play(stream);
    stream.socket.dispatchEvent(new Event('error'));
    assert.deepEqual(stream.ended, [expected]);
    assert.equal(stream.socket.readyState, TestSocket.CLOSED);
  }
});

test('cancels the video-only startup fallback without requesting another session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const stream = setup(true);
  await play(stream, true);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  const first = stream.socket;
  t.mock.timers.tick(30000);
  assert.notEqual(stream.socket, first);
  const next = stream.socket;
  stream.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(next.readyState, TestSocket.CLOSED);
  t.mock.timers.tick(60000);
  assert.equal(stream.socket, next);
  assert.deepEqual(stream.ended, []);
});

test('does not fall back to video only after synchronized output starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const stream = setup(true);
  await play(stream, true);
  sendReport(stream.socket, 3, 1, 100);
  sendReport(stream.socket, 7, 2, 42);
  sendAudio(stream.socket, 42, 1);
  let sequence = sendPicture(stream.socket, 0, 100, 1);
  sequence = sendPicture(stream.socket, 1, 9100, sequence);
  sendPicture(stream.socket, 0, 18100, sequence);
  drain(stream.source);
  assert.deepEqual(stream.source.allocations, [
    stream.source.mime,
    stream.source.audioMime
  ]);
  const first = stream.socket;
  t.mock.timers.tick(30000);
  assert.equal(stream.socket, first);
  assert.deepEqual(stream.ended, [false]);
});

test('releases the unsynchronized startup queue and retries video only once', async () => {
  const stream = setup(true);
  await play(stream, true);
  const first = stream.socket;
  const source = stream.source;
  let sequence = sendPicture(first, 0, 100, 1);
  sequence = sendPicture(first, 1, 9100, sequence);
  sendPicture(first, 0, 18100, sequence);
  for (let i = 0; i < 512 && stream.socket === first; i++) {
    sendAudio(first, 42 + i * 1024, i + 1);
  }
  assert.equal(first.readyState, TestSocket.CLOSED);
  assert.notEqual(stream.socket, first);
  assert.deepEqual(source.allocations, []);
  assert.deepEqual(stream.ended, []);
  const next = stream.socket;
  stream.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(next.readyState, TestSocket.CLOSED);
  assert.deepEqual(stream.ended, []);
});
