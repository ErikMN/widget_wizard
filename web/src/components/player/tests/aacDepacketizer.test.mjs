import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let parseRtpPacket;
let parseAacFormat;
let createAacDepacketizer;
let createAacTrackTimeline;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp';
  ({ parseRtpPacket } = await server.ssrLoadModule(base + '/rtp.ts'));
  ({ parseAacFormat } = await server.ssrLoadModule(base + '/aac/aacFormat.ts'));
  ({ createAacDepacketizer } = await server.ssrLoadModule(
    base + '/aac/aacDepacketizer.ts'
  ));
  ({ createAacTrackTimeline } = await server.ssrLoadModule(
    base + '/aac/aacTrackTiming.ts'
  ));
});
after(async () => server?.close());

const format = (config = '1188') =>
  parseAacFormat({
    encoding: 'MPEG4-GENERIC',
    payloadType: 97,
    clockRate: 48000,
    channels: 1,
    formatParameters:
      'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=' +
      config +
      ';sizelength=13;indexlength=3;indexdeltalength=3'
  });
const bytes = (...values) => Uint8Array.of(...values);
const payload = (sizes, data) => {
  const result = new Uint8Array(2 + 2 * sizes.length + data.length);
  const view = new DataView(result.buffer);
  view.setUint16(0, 16 * sizes.length);
  for (const [index, size] of sizes.entries()) {
    view.setUint16(2 + 2 * index, size << 3);
  }
  result.set(data, 2 + 2 * sizes.length);
  return result;
};
const packet = (data, options = {}) => {
  const {
    timestamp = 100,
    sequence = 1,
    marker = true,
    ssrc = 1,
    payloadType = 97
  } = options;
  const rtp = new Uint8Array(12 + data.length);
  const view = new DataView(rtp.buffer);
  rtp[0] = 0x80;
  rtp[1] = payloadType | (marker ? 0x80 : 0);
  view.setUint16(2, sequence);
  view.setUint32(4, timestamp);
  view.setUint32(8, ssrc);
  rtp.set(data, 12);
  return parseRtpPacket(rtp);
};

test('preserves complete and concatenated AAC access units across RTP wraparound', () => {
  for (const config of ['1188', '118c']) {
    const settings = format(config);
    const stream = createAacDepacketizer(settings);
    const duration = settings.frameDuration;
    const timestamp = 0xffffff00;
    const first = packet(payload([2, 1], bytes(1, 2, 3)), {
      timestamp,
      sequence: 65535
    });
    const result = stream.push(first);
    first.payload.fill(0);
    assert.deepEqual(result, [
      { timestamp, ssrc: 1, data: bytes(1, 2), duration, discontinuity: true },
      {
        timestamp: (timestamp + duration) >>> 0,
        ssrc: 1,
        data: bytes(3),
        duration,
        discontinuity: false
      }
    ]);
    const next = packet(payload([1], bytes(4)), {
      timestamp: (timestamp + duration * 2) >>> 0,
      sequence: 0
    });
    assert.equal(stream.push(next)[0].discontinuity, false);
    assert.deepEqual(stream.push(next), []);
    assert.equal(stream.finish(), true);
    assert.throws(() => stream.push(next), /closed/);
  }
});

test('reassembles AAC fragments only when length and final marker agree', () => {
  const stream = createAacDepacketizer(format());
  const first = packet(payload([5], bytes(1, 2)), {
    marker: false,
    sequence: 65535
  });
  assert.deepEqual(stream.push(first), []);
  first.payload.fill(0);
  assert.deepEqual(
    stream.push(packet(payload([5], bytes(3)), { marker: false, sequence: 0 })),
    []
  );
  const result = stream.push(
    packet(payload([5], bytes(4, 5)), { sequence: 1 })
  );
  assert.deepEqual(result, [
    {
      timestamp: 100,
      ssrc: 1,
      data: bytes(1, 2, 3, 4, 5),
      duration: 1024,
      discontinuity: true
    }
  ]);
  assert.equal(stream.finish(), true);
});

test('drops damaged fragments and resumes with the next complete AU', () => {
  for (const tail of [
    packet(payload([4], bytes(3, 4)), { sequence: 3 }),
    packet(payload([5], bytes(3, 4)), { sequence: 2 }),
    packet(payload([4], bytes(3, 4)), { sequence: 2, marker: false }),
    packet(payload([4], bytes(3)), { sequence: 2 }),
    packet(payload([4], bytes(3, 4, 5)), { sequence: 2 })
  ]) {
    const stream = createAacDepacketizer(format());
    stream.push(packet(payload([4], bytes(1, 2)), { marker: false }));
    assert.deepEqual(stream.push(tail), []);
    assert.deepEqual(
      stream.push(
        packet(payload([4], bytes(1, 2, 3, 4)), {
          sequence: tail.sequenceNumber + 1
        })
      ),
      []
    );
    const result = stream.push(
      packet(payload([1], bytes(9)), {
        timestamp: 1124,
        sequence: tail.sequenceNumber + 2
      })
    );
    assert.equal(result[0].discontinuity, true);
    assert.deepEqual(result[0].data, bytes(9));
  }
});

test('rejects malformed and interleaved AU headers without retaining payloads', () => {
  for (const invalid of [
    bytes(0, 0, 1, 2, 3),
    bytes(0, 15, 0, 8, 1),
    bytes(0, 32, 0, 8, 1),
    bytes(0, 16, 0, 0, 1),
    bytes(0, 16, 0, 9, 1),
    bytes(0, 32, 0, 8, 0, 9, 1, 2),
    payload([1, 2], bytes(1, 2)),
    payload([1], bytes(1, 2))
  ]) {
    const stream = createAacDepacketizer(format());
    assert.deepEqual(stream.push(packet(invalid)), []);
    assert.equal(stream.finish(), false);
  }
});

test('marks packet loss, missing audio intervals and source changes', () => {
  const stream = createAacDepacketizer(format());
  const data = payload([1], bytes(1));
  assert.equal(stream.push(packet(data))[0].discontinuity, true);
  assert.deepEqual(
    stream.push(packet(data, { sequence: 2, payloadType: 96 })),
    []
  );
  assert.equal(
    stream.push(packet(data, { sequence: 2, timestamp: 1124 }))[0]
      .discontinuity,
    false
  );
  assert.equal(
    stream.push(packet(data, { sequence: 4, timestamp: 2148 }))[0]
      .discontinuity,
    true
  );
  assert.equal(
    stream.push(packet(data, { sequence: 5, timestamp: 4196 }))[0]
      .discontinuity,
    true
  );
  assert.deepEqual(
    stream.push(packet(data, { sequence: 6, timestamp: 3172 })),
    []
  );
  assert.equal(
    stream.push(packet(data, { sequence: 7, timestamp: 5220 }))[0]
      .discontinuity,
    true
  );
  assert.equal(
    stream.push(packet(data, { sequence: 1, timestamp: 20, ssrc: 2 }))[0]
      .discontinuity,
    true
  );
});

test('discards an unfinished fragment on completion or abort', () => {
  const stream = createAacDepacketizer(format());
  const first = packet(payload([2], bytes(1)), { marker: false });
  stream.push(first);
  assert.equal(stream.finish(), false);
  assert.throws(() => stream.push(first), /closed/);
  const interrupted = createAacDepacketizer(format());
  interrupted.push(first);
  interrupted.abort();
  assert.equal(interrupted.finish(), false);
});

test('preserves real FFmpeg AAC-LC access units and their timestamps', () => {
  const frames = [
    'ATSU2sldlkurJdQU6b/fzq21qX/28fv51rjV6//i9fv51rjV6//sX+POta1qxtTs26555g1lss9wovf7KBg3QPpQr6UD6fTWYD6fT6UAfT6fTWB9Pp9NdBgB9Pp9NZmwBrnrRYtUn823SIQxM+UTPlEz5fKImD5fLjEwfL5cSYPl8vlFEQA+Xy+XGKIAWXPWcCQkJCQkJCQkJCQkJCTn',
    'ATbxivrGT+P6fr1xx51OJqaau5G/clqtKgf+G0vufHxmbd9/cD4zAZ9AGT4Az+4HxmMM/uAfxYBw'
  ].map((value) => Uint8Array.from(Buffer.from(value, 'base64')));
  const data = Uint8Array.from(frames.flatMap((frame) => [...frame]));
  const stream = createAacDepacketizer(format('118856e500'));
  const result = stream.push(
    packet(
      payload(
        frames.map((frame) => frame.length),
        data
      ),
      { timestamp: 0 }
    )
  );
  assert.deepEqual(
    result.map((unit) => unit.data),
    frames
  );
  assert.deepEqual(
    result.map((unit) => unit.timestamp),
    [0, 1024]
  );
  assert.equal(stream.finish(), true);
});

test('preserves the AAC timeline through concatenation, fragment loss and RTP wraparound', () => {
  for (const config of ['1188', '118c']) {
    const settings = format(config);
    const stream = createAacDepacketizer(settings);
    const track = createAacTrackTimeline(settings);
    const duration = settings.frameDuration;
    const timestamp = 0xffffff00;
    const push = (data, options) =>
      stream.push(packet(data, options)).map(track.push);

    const first = push(payload([2, 1], bytes(1, 2, 3)), {
      timestamp,
      sequence: 65535
    });
    assert.deepEqual(
      first.map((sample) => sample.decodeTimestamp),
      [0n, BigInt(duration)]
    );
    const lost = (timestamp + duration * 2) >>> 0;
    assert.deepEqual(
      push(payload([4], bytes(4, 5)), {
        timestamp: lost,
        sequence: 0,
        marker: false
      }),
      []
    );
    assert.deepEqual(
      push(payload([4], bytes(6, 7)), {
        timestamp: lost,
        sequence: 2
      }),
      []
    );

    const recovered = (timestamp + duration * 3) >>> 0;
    assert.deepEqual(
      push(payload([2], bytes(8)), {
        timestamp: recovered,
        sequence: 3,
        marker: false
      }),
      []
    );
    const samples = push(payload([2], bytes(9)), {
      timestamp: recovered,
      sequence: 4
    });
    assert.equal(samples.length, 1);
    assert.equal(samples[0].decodeTimestamp, BigInt(duration * 3));
    assert.equal(samples[0].unit.discontinuity, true);
    assert.equal(samples[0].unit.duration, duration);
    assert.deepEqual(samples[0].unit.data, bytes(8, 9));

    const next = push(payload([1], bytes(10)), {
      timestamp: (timestamp + duration * 4) >>> 0,
      sequence: 5
    });
    assert.equal(next.length, 1);
    assert.equal(next[0].decodeTimestamp, BigInt(duration * 4));
    assert.equal(next[0].unit.discontinuity, false);
    assert.equal(stream.finish(), true);
    track.close();
  }
});
