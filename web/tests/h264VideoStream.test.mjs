import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let startH264VideoStream;
let RtspParser;
before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true } });
  const base = '/src/components/player/native/rtsp';
  ({ startH264VideoStream } = await server.ssrLoadModule(base + '/h264/h264VideoStream.ts'));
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
  close() { this.readyState = TestSocket.CLOSED; }
  send(data) { this.sent.push(...new RtspParser().parse(data)); }
  message(data) { this.dispatchEvent(new MessageEvent('message', { data: data.buffer })); }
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
  static isTypeSupported(type) { return type.startsWith('video/mp4; codecs="avc1.'); }
  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('sourceopen'));
  }
  addSourceBuffer(type) {
    this.mime = type;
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
const urls = {
  url: 'rtsp://camera/axis-media/media.amp',
  websocketUrl: 'wss://camera/rtsp-over-websocket',
  tokenUrl: 'https://camera/axis-cgi/rtspwssession.cgi'
};
const setup = () => {
  let socket;
  let source;
  const ended = [];
  const video = new TestVideo();
  globalThis.WebSocket = class extends TestSocket {
    constructor() { super(); socket = this; }
  };
  globalThis.MediaSource = TestSource;
  URL.createObjectURL = (value) => { source = value; return 'blob:test'; };
  URL.revokeObjectURL = () => {};
  const stop = startH264VideoStream(video, urls, 0, (retry) => ended.push(retry));
  stops.push(stop);
  return { socket, source, video, ended, stop };
};
const encoder = new TextEncoder();
const reply = (socket, headers = {}, body = '') => {
  const sequence = socket.sent.at(-1).headers.get('cseq');
  const fields = { CSeq: sequence, ...headers };
  if (body) fields['Content-Length'] = encoder.encode(body).length;
  socket.message(encoder.encode('RTSP/1.0 200 OK\r\n' +
    Object.entries(fields).map(([name, value]) => name + ': ' + value + '\r\n').join('') +
    '\r\n' + body));
};
const play = async (stream) => {
  const { socket, source } = stream;
  source.open();
  socket.open();
  await new Promise((resolve) => setImmediate(resolve));
  reply(socket);
  reply(socket, { 'Content-Type': 'application/sdp' }, [
    'v=0', 'a=control:*', 'm=video 0 RTP/AVP 96', 'a=control:video',
    'a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1'
  ].join('\r\n'));
  reply(socket, { Session: 'session', Transport: 'RTP/AVP/TCP;unicast;interleaved=2-3' });
  reply(socket);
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
  ['CRA=', 'Z0LACtolsBEAAAMAAQAAAwAUjxImoA==', 'aM4PyA==',
    'ZYiEOhGKAAIY8cAAQPY4AAh5SeA=', 'ZWIhDoRigACGPHAAED2OAAIeUng='],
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
  stream.socket.message(interleave(3, Uint8Array.of(0x81, 203, 0, 1, 0, 0, 0, 1)));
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
  stream.socket.message(interleave(3, Uint8Array.of(0x81, 203, 0, 1, 0, 0, 0, 1)));
  while (buffer.updating) buffer.complete();
  assert.deepEqual(buffer.chunks.map((chunk) => String.fromCharCode(...chunk.subarray(4, 8))),
    ['ftyp', 'moof', 'moof']);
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
  assert.deepEqual(buffer.chunks.map((chunk) => String.fromCharCode(...chunk.subarray(4, 8))),
    ['ftyp', 'moof']);
});
