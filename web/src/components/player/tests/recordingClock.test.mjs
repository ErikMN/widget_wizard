import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let parseNptRange;
let readRecordingAnchor;
let recordingMediaOrigin;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ parseNptRange, readRecordingAnchor, recordingMediaOrigin } =
    await server.ssrLoadModule(
      '/src/components/player/native/rtsp/recordingClock.ts'
    ));
});
after(async () => server?.close());

const video = 'rtsp://camera/video';
const audio = 'rtsp://camera/audio';
const info = (uri, timestamp, sequence = 1) =>
  `url=${uri};seq=${sequence};rtptime=${timestamp}`;

test('reads numeric NPT ranges without substituting the requested position', () => {
  assert.deepEqual(parseNptRange('npt=5.25-20.5'), { start: 5.25, end: 20.5 });
  assert.deepEqual(parseNptRange('npt=01:02:03.5-02:00:00'), {
    start: 3723.5,
    end: 7200
  });
  assert.deepEqual(parseNptRange('npt=0-'), { start: 0 });
  assert.deepEqual(parseNptRange('npt=5.-5.'), { start: 5, end: 5 });
});

test('does not invent numeric range metadata from live or malformed headers', () => {
  for (const range of [
    undefined,
    'npt=now-',
    'npt=-10',
    'clock=20260101T000000Z-',
    'npt=8-7',
    'npt=1e3-',
    'npt=1-2junk',
    'npt=00:60:00-',
    'npt=0:0:60-',
    'npt=9007199254740992-',
    'npt=1-2-3'
  ]) {
    assert.equal(parseNptRange(range), undefined, range);
  }
});

test('selects the RTP reference by the negotiated track URI', () => {
  assert.deepEqual(
    readRecordingAnchor(
      'npt=8-20',
      info(audio, 123) + ', ' + info(video, 456),
      video
    ),
    { range: { start: 8, end: 20 }, rtpTimestamp: 456 }
  );
  assert.deepEqual(
    readRecordingAnchor('npt=0-', 'url=rtsp://camera/video;rtptime=0', video),
    { range: { start: 0 }, rtpTimestamp: 0 }
  );
  assert.equal(
    readRecordingAnchor('npt=8-20', info(audio, 123), video),
    undefined
  );
  assert.equal(
    readRecordingAnchor('npt=now-', info(video, 456), video),
    undefined
  );
});

test('rejects missing, ambiguous and invalid RTP reference information', () => {
  for (const header of [
    undefined,
    'url=rtsp://camera/video;seq=1',
    info(video, 456) + ',' + info(video, 789),
    info(video, 456) + ';rtptime=789',
    info(video, 456) + ';seq=2',
    info(video, 0x100000000),
    info(video, -1),
    info(video, 456, 65536),
    'url=video;rtptime=456',
    'url=http://camera/video;rtptime=456',
    'url=rtsp://user@camera/video;rtptime=456',
    'url=rtsp://camera/video#x;rtptime=456'
  ]) {
    assert.equal(
      readRecordingAnchor('npt=8-20', header, video),
      undefined,
      header
    );
  }
});

test('maps an emitted picture after a seek using the server range and actual presentation time', () => {
  const anchor = readRecordingAnchor('npt=8-20', info(video, 90000), video);
  assert.equal(recordingMediaOrigin(anchor, 135000, 0.25, 90000), 8.25);
  assert.equal(recordingMediaOrigin(anchor, 90000, 0.5, 90000), 7.5);
  assert.equal(recordingMediaOrigin(anchor, 45000, 0, 90000), 7.5);
});

test('handles RTP wraparound in both directions and rejects half-cycle ambiguity', () => {
  const anchor = readRecordingAnchor(
    'npt=8-20',
    info(video, 0xfffffff0),
    video
  );
  assert.equal(recordingMediaOrigin(anchor, 89984, 0, 90000), 9);
  const reverse = readRecordingAnchor('npt=8-20', info(video, 89984), video);
  assert.equal(recordingMediaOrigin(reverse, 0xfffffff0, 0, 90000), 7);
  assert.equal(recordingMediaOrigin(anchor, 0x7ffffff0, 0, 90000), undefined);
});

test('validates timing inputs and allows negative media-zero offsets', () => {
  const anchor = readRecordingAnchor('npt=0-20', info(video, 10), video);
  assert.equal(recordingMediaOrigin(anchor, 10, 0.25, 90000), -0.25);
  for (const timestamp of [-1, 0x100000000, 1.5, NaN]) {
    assert.equal(recordingMediaOrigin(anchor, timestamp, 0, 90000), undefined);
  }
  for (const time of [-1, Infinity, NaN]) {
    assert.equal(recordingMediaOrigin(anchor, 10, time, 90000), undefined);
  }
  assert.equal(recordingMediaOrigin(anchor, 10, 0, 0), undefined);
});

test('matches equivalent RTSP hosts and default ports without changing resource identity', () => {
  const range = 'npt=8-20';
  const expected = { range: { start: 8, end: 20 }, rtpTimestamp: 456 };
  assert.deepEqual(
    readRecordingAnchor(range, info('rtsp://CAMERA:554/video', 456), video),
    expected
  );
  assert.deepEqual(
    readRecordingAnchor(range, info(video, 456), 'rtsp://CAMERA:554/video'),
    expected
  );
  assert.deepEqual(
    readRecordingAnchor(
      range,
      info('rtsp://[2001:db8::1]:554/video', 456),
      'rtsp://[2001:DB8::1]/video'
    ),
    expected
  );
  for (const uri of [
    'rtsp://camera:8554/video',
    'rtsp://camera/Video',
    'rtsp://camera/video?track=2',
    'rtsp://camera/video?'
  ]) {
    assert.equal(readRecordingAnchor(range, info(uri, 456), video), undefined);
  }
  assert.equal(
    readRecordingAnchor(
      range,
      info(video, 456) + ',' + info('rtsp://CAMERA:554/video', 789),
      video
    ),
    undefined
  );
});

test('rejects malformed control URLs instead of accepting browser normalization', () => {
  const range = 'npt=8-20';
  for (const uri of [
    'rtsp://cam\tera/video',
    'rtsp://camera/video#',
    'rtsp://camera/vi\ndeo',
    'rtsp://camera/ video'
  ]) {
    assert.equal(readRecordingAnchor(range, info(uri, 456), video), undefined);
  }
  assert.equal(
    readRecordingAnchor(range, info(video, 456), 'rtsp://cam\tera/video'),
    undefined
  );
});

test('validates the NPT anchor when called directly', () => {
  for (const start of [-1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      recordingMediaOrigin(
        { range: { start }, rtpTimestamp: 10 },
        10,
        0,
        90000
      ),
      undefined
    );
  }
});
