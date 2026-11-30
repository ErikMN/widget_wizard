import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let parseRtpPacket;
let parseH264Format;
let createH264AccessUnitAssembler;
let createH264TrackTimeline;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp';
  ({ parseRtpPacket } = await server.ssrLoadModule(base + '/rtp.ts'));
  ({ parseH264Format } = await server.ssrLoadModule(
    base + '/h264/h264Format.ts'
  ));
  ({ createH264AccessUnitAssembler } = await server.ssrLoadModule(
    base + '/h264/h264AccessUnit.ts'
  ));
  ({ createH264TrackTimeline } = await server.ssrLoadModule(
    base + '/h264/h264TrackTiming.ts'
  ));
});

after(async () => {
  await server?.close();
});

/* Eight pictures encoded with libx264. RTP timestamps are taken from
 * ffprobe in a 90 kHz timescale. Unregistered encoder SEI is omitted.
 * The fixture documentation records the generation and extraction steps.
 */
const variableRate = [
  [
    0,
    [
      'CRA=',
      'Z2QACqzZSWwEQAAAAwBAAAAMg8SJZYA=',
      'aOvjyyLA',
      'ZYiEADv//uOr+BTRr6HPd6RRN6/0YwqhO/k='
    ]
  ],
  [14400, ['CTA=', 'QZojbEP//quA']],
  [3600, ['CVA=', 'QZ5BeId/RsE=']],
  [10800, ['CVA=', 'AZ5iakN/TEA=']],
  [39600, ['CTA=', 'QZpmSahBaJlMCF///pc=']],
  [25200, ['CVA=', 'QZ6ERREsO/9GwQ==']],
  [28800, ['CVA=', 'AZ6lakL/VcE=']],
  [43200, ['CTA=', 'QZqnSahBbJlMCFf//lc=']]
];

const hrd = [
  [
    0,
    [
      'CRA=',
      'Z2QACazZSWwEQAAAAwBAAAAMuAgBhoAGGqSzAPiRLLA=',
      'aOvssiw=',
      'BgAFk8gQRleA',
      'BgEDAACAgA==',
      'ZYiEABr//u6CvgU3X8QPwzzx+tAhXPjk9cR/wQ=='
    ]
  ],
  [10800, ['CTA=', 'BgEDACEAgA==', 'QZojbEGv/trg']],
  [3600, ['CVA=', 'BgEDAEBAgA==', 'QZ5BeINfFdE=']],
  [7200, ['CVA=', 'BgEDAGBAgA==', 'AZ5iakGvFdA=']],
  [21600, ['CTA=', 'BgEDAIEAgA==', 'QZpmSahBaJlMCDX//trh']],
  [14400, ['CVA=', 'BgEDAKBAgA==', 'QZ6ERREsGv8V0Q==']],
  [18000, ['CVA=', 'BgEDAMBAgA==', 'AZ6lakGvFdE=']],
  [25200, ['CTA=', 'BgEDAOCAgA==', 'QZqnSahBbJlMCDX//trh']]
];

const nalBytes = (value) => Uint8Array.from(Buffer.from(value, 'base64'));

const packet = (nal, sequence, timestamp, marker) => {
  const bytes = new Uint8Array(12 + nal.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x80;
  bytes[1] = 96 | (marker ? 0x80 : 0);
  view.setUint16(2, sequence);
  view.setUint32(4, timestamp);
  view.setUint32(8, 1);
  bytes.set(nal, 12);
  return parseRtpPacket(bytes);
};

const collect = (fixture, markers) => {
  const assembler = createH264AccessUnitAssembler(
    96,
    parseH264Format('packetization-mode=1')
  );
  const timeline = createH264TrackTimeline();
  const samples = [];
  let sequence = 65530;
  for (const [pts, nals] of fixture) {
    for (const [index, nal] of nals.entries()) {
      const timestamp = (0xfffff000 + pts) >>> 0;
      const marker = markers && index === nals.length - 1;
      const units = assembler.push(
        packet(nalBytes(nal), sequence++, timestamp, marker)
      );
      for (const unit of units) {
        samples.push(...timeline.push(unit));
      }
    }
  }
  const tail = assembler.finish();
  assert.ok(tail);
  for (const unit of tail) {
    samples.push(...timeline.push(unit));
  }
  samples.push(...timeline.finish(3600));
  assert.equal(samples.length, fixture.length);
  assert.deepEqual(
    samples.map((sample) => sample.unit.nalUnits),
    fixture.map(([, nals]) => nals.map(nalBytes))
  );
  assert.deepEqual(
    samples.map((sample) => sample.presentationTimestamp),
    fixture.map(([pts]) => pts)
  );
  assert.deepEqual(
    samples.map((sample) => sample.startsRun),
    fixture.map((_, index) => index === 0)
  );
  return samples;
};

const times = (sample) => [
  sample.presentationTimestamp,
  sample.decodeTimestamp,
  sample.duration,
  sample.compositionOffset
];

test('times real variable-rate B pictures from RTP through the track timeline', () => {
  for (const markers of [true, false]) {
    const samples = collect(variableRate, markers);
    const sps = samples[0].unit.configuration.sps.info;
    assert.equal(sps.picOrderCntType, 0);
    assert.equal(sps.vui.timing.fixedFrameRate, false);
    assert.equal(sps.vui.maxNumReorderFrames, 2);
    assert.equal(sps.vui.nalHrd, undefined);
    assert.deepEqual(samples.map(times), [
      [0, 0, 3600, 0],
      [14400, 3600, 10800, 10800],
      [3600, 14400, 7200, -10800],
      [10800, 21600, 3600, -10800],
      [39600, 25200, 3600, 14400],
      [25200, 28800, 3600, -3600],
      [28800, 32400, 10800, -3600],
      [43200, 43200, 3600, 0]
    ]);
  }
});

test('matches ffprobe decode times for real H.264 HRD and picture timing SEI', () => {
  for (const markers of [true, false]) {
    const samples = collect(hrd, markers);
    const sps = samples[0].unit.configuration.sps.info;
    assert.ok(sps.vui.nalHrd);
    assert.equal(sps.vui.lowDelayHrd, false);
    assert.equal(sps.vui.picStructPresent, true);
    assert.deepEqual(
      samples.map((sample) => sample.decodeTimestamp),
      [-7200, -3600, 0, 3600, 7200, 10800, 14400, 18000]
    );
    assert.ok(samples.every((sample) => sample.duration === 3600));
  }
});
