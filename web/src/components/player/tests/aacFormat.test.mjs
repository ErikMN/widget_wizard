import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let parseAacFormat;
before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ parseAacFormat } = await server.ssrLoadModule(
    '/src/components/player/native/rtsp/aac/aacFormat.ts'
  ));
});
after(async () => server?.close());

const parameters =
  'streamtype=5;profile-level-id=2;mode=AAC-hbr;config=1188;' +
  'sizelength=13;indexlength=3;indexdeltalength=3;bitrate=32000';
const payload = (options = {}) => ({
  encoding: 'MPEG4-GENERIC',
  payloadType: 97,
  clockRate: 48000,
  channels: 1,
  formatParameters: parameters,
  ...options
});
const withConfig = (config, options = {}) =>
  payload({
    formatParameters: parameters.replace('1188', config),
    ...options
  });
const hex = (bits) => {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return padded
    .match(/.{8}/g)
    .map((byte) => Number.parseInt(byte, 2).toString(16).padStart(2, '0'))
    .join('');
};

test('parses the documented Axis AAC-hbr configuration', () => {
  const format = parseAacFormat(payload());
  assert.deepEqual(format, {
    payloadType: 97,
    audioSpecificConfig: Uint8Array.of(0x11, 0x88),
    sampleRate: 48000,
    channels: 1,
    frameDuration: 1024,
    codec: 'mp4a.40.2',
    bitrate: 32000
  });
  const narrow = parseAacFormat(withConfig('1408', { clockRate: 16000 }));
  assert.equal(narrow.sampleRate, 16000);
  assert.equal(narrow.frameDuration, 1024);
});

test('derives frame duration and codec from AudioSpecificConfig', () => {
  for (const [config, duration, codec] of [
    ['1210', 1024, 'mp4a.40.2'],
    ['1214', 960, 'mp4a.40.2'],
    ['0a10', 1024, 'mp4a.40.1']
  ]) {
    const format = parseAacFormat(
      withConfig(config, { clockRate: 44100, channels: 2 })
    );
    assert.equal(format.frameDuration, duration);
    assert.equal(format.codec, codec);
  }
});

test('preserves explicit sampling frequency and the real FFmpeg ASC', () => {
  const explicit = hex(
    '00010' + '1111' + (48000).toString(2).padStart(24, '0') + '0001' + '000'
  );
  const format = parseAacFormat(withConfig(explicit));
  assert.equal(format.sampleRate, 48000);
  const ffmpeg = parseAacFormat(withConfig('118856e500'));
  assert.deepEqual(
    ffmpeg.audioSpecificConfig,
    Uint8Array.of(0x11, 0x88, 0x56, 0xe5, 0)
  );
});

test('handles case-insensitive parameter names and absent optional bitrate', () => {
  const format = parseAacFormat(
    payload({
      formatParameters:
        parameters.replace(';bitrate=32000', '').toUpperCase() +
        ';constantDuration=1024'
    })
  );
  assert.equal(format.bitrate, undefined);
  assert.equal(format.frameDuration, 1024);
});

test('rejects incompatible SDP and unsupported packet header layouts', () => {
  for (const options of [
    { encoding: 'AAC' },
    { clockRate: 16000 },
    { channels: 2 },
    ...[
      'mode=generic',
      'streamtype=4',
      'sizelength=12',
      'indexlength=2',
      'indexdeltalength=2',
      'profile-level-id=256'
    ].map((change) => ({
      formatParameters: parameters.replace(
        new RegExp(change.split('=')[0] + '=[^;]+'),
        change
      )
    })),
    ...[
      'maxDisplacement=1024',
      'de-interleaveBufferSize=32',
      'ctsDeltaLength=1',
      'dtsDeltaLength=1',
      'randomAccessIndication=1',
      'auxiliaryDataSizeLength=1',
      'constantSize=1',
      'streamStateIndication=1',
      'constantDuration=960',
      'objectType=1',
      'config=1188',
      'bitrate=32000',
      'invalid'
    ].map((extra) => ({ formatParameters: parameters + ';' + extra })),
    { formatParameters: parameters.replace('bitrate=32000', 'bitrate=1e3') },
    { formatParameters: parameters.replace('profile-level-id=2;', '') }
  ]) {
    assert.throws(() => parseAacFormat(payload(options)), /AAC/);
  }
});

test('rejects truncated, malformed or unsupported decoder configurations', () => {
  for (const value of [
    '',
    '11',
    '118',
    '11xz',
    '118800',
    '1189',
    '118a',
    '118856e580',
    '2b88',
    '1688',
    '1180',
    '1198',
    '1788',
    '118856e5'
  ]) {
    assert.throws(() => parseAacFormat(withConfig(value)), /AAC/);
  }
});

test('allows the documented VAPIX streamtype omission only when explicitly requested', () => {
  /* VAPIX RTSP DESCRIBE example, 16 kHz mono AAC-LC. */
  const legacy = payload({
    clockRate: 16000,
    formatParameters:
      'profile-level-id=15; mode=AAC-hbr;config=1408; ' +
      'SizeLength=13; IndexLength=3;IndexDeltaLength=3; Profile=1; bitrate=64000;'
  });
  const compatibility = { allowMissingStreamType: true };
  assert.throws(() => parseAacFormat(legacy), /AAC RTP format/);
  assert.deepEqual(parseAacFormat(legacy, compatibility), {
    payloadType: 97,
    audioSpecificConfig: Uint8Array.of(0x14, 0x08),
    sampleRate: 16000,
    channels: 1,
    frameDuration: 1024,
    codec: 'mp4a.40.2',
    bitrate: 64000
  });
  for (const extra of [
    'streamtype=4',
    'streamtype=invalid',
    'streamtype=',
    'SizeLength=13'
  ]) {
    assert.throws(
      () =>
        parseAacFormat(
          {
            ...legacy,
            formatParameters: legacy.formatParameters + extra
          },
          compatibility
        ),
      /AAC/
    );
  }
  for (const change of [
    'mode=generic',
    'config=2b88',
    'SizeLength=12',
    'IndexLength=2'
  ]) {
    assert.throws(
      () =>
        parseAacFormat(
          {
            ...legacy,
            formatParameters: legacy.formatParameters.replace(
              new RegExp(change.split('=')[0] + '=[^;]+'),
              change
            )
          },
          compatibility
        ),
      /AAC/
    );
  }
  assert.throws(
    () => parseAacFormat({ ...legacy, clockRate: 48000 }, compatibility),
    /AAC/
  );
});
