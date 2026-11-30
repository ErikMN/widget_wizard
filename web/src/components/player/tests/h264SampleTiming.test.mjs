import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let createH264SampleTimeline;
let createH264PresentationClock;
let parseH264Format;
let createH264ParameterSetStore;
let h264ReorderLimit;
let createH264TrackTimeline;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp/h264';
  ({ createH264SampleTimeline } = await server.ssrLoadModule(
    base + '/h264SampleTiming.ts'
  ));
  ({ h264ReorderLimit } = await server.ssrLoadModule(
    base + '/h264ReorderLimit.ts'
  ));
  ({ createH264TrackTimeline } = await server.ssrLoadModule(
    base + '/h264TrackTiming.ts'
  ));
  ({ createH264PresentationClock } = await server.ssrLoadModule(
    base + '/h264Timing.ts'
  ));
  ({ parseH264Format } = await server.ssrLoadModule(base + '/h264Format.ts'));
  ({ createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/h264Configuration.ts'
  ));
});

after(async () => {
  await server?.close();
});

/* Use real progressive SPS and PPS bytes. Synthetic timing cases use
 * POC type 0 unless the test explicitly selects another picture order mode.
 */
const configuration = (reorder = 0, timing, options = {}) => {
  const format = parseH264Format(
    'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
  );
  const config = createH264ParameterSetStore(format).resolve(0);
  return {
    ...config,
    sps: {
      ...config.sps,
      info: {
        ...config.sps.info,
        picOrderCntType: 0,
        ...options,
        vui: {
          ...config.sps.info.vui,
          maxNumReorderFrames: reorder,
          timing,
          ...options.vui
        }
      }
    }
  };
};

const unit = (config, timestamp, options = {}) => ({
  timestamp,
  ssrc: 1,
  nalUnits: [],
  configuration: config,
  isIdr: false,
  discontinuity: false,
  ...options
});
const idr = (config, timestamp) =>
  unit(config, timestamp, { isIdr: true, discontinuity: true });
const times = (sample) => [
  sample.presentationTimestamp,
  sample.decodeTimestamp,
  sample.duration,
  sample.compositionOffset
];

/* Existing timing strategies release at most one sample per call. */
const createSingleSampleTimeline = (config) => {
  const timeline = createH264SampleTimeline(config);
  const single = (samples) => {
    assert.ok(samples.length <= 1);
    return samples[0];
  };
  return {
    push: (picture, pts) => single(timeline.push(picture, pts)),
    finish: (duration) => single(timeline.finish(duration))
  };
};

test('times non-reordered variable-rate pictures from the following timestamp', () => {
  const config = configuration();
  const timeline = createSingleSampleTimeline(config);
  const clock = createH264PresentationClock();
  const input = [
    idr(config, 0xfffffff0),
    unit(config, 2984),
    unit(config, 11984)
  ];
  const results = input.map((picture) =>
    timeline.push(picture, clock(picture))
  );
  assert.equal(results[0], undefined);
  assert.equal(results[1].unit, input[0]);
  assert.deepEqual(times(results[1]), [0, 0, 3000, 0]);
  assert.deepEqual(times(results[2]), [3000, 3000, 9000, 0]);
  assert.deepEqual(times(timeline.finish(3600)), [12000, 12000, 3600, 0]);
  assert.equal(timeline.finish(), undefined);
  assert.throws(() => timeline.push(input[2], 16000), /closed/);
});

test('does not invent a duration for the final variable-rate picture', () => {
  const config = configuration();
  const timeline = createSingleSampleTimeline(config);
  assert.equal(timeline.push(idr(config, 10), 0), undefined);
  assert.equal(timeline.finish(), undefined);
});

test('constructs a decode schedule for reordered fixed-rate pictures', () => {
  const config = configuration(2, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const timeline = createSingleSampleTimeline(config);
  const clock = createH264PresentationClock();
  const offsets = [0, 10800, 3600, 7200, 18000, 14400];
  const result = offsets.map((offset, index) => {
    const timestamp = (0xfffff000 + offset) >>> 0;
    const picture =
      index === 0 ? idr(config, timestamp) : unit(config, timestamp);
    return times(timeline.push(picture, clock(picture)));
  });
  assert.deepEqual(result, [
    [0, -7200, 3600, 7200],
    [10800, -3600, 3600, 14400],
    [3600, 0, 3600, 3600],
    [7200, 3600, 3600, 3600],
    [18000, 7200, 3600, 10800],
    [14400, 10800, 3600, 3600]
  ]);
  assert.equal(timeline.finish(), undefined);
});

test('rounds fractional cadence boundaries without accumulating duration error', () => {
  const config = configuration(1, {
    numUnitsInTick: 1001,
    timeScale: 48000,
    fixedFrameRate: true
  });
  const timeline = createSingleSampleTimeline(config);
  const anchor = 100000;
  const count = 24000;
  let previous;
  let total = 0;
  for (let index = 0; index < count; index++) {
    const pts = anchor + Math.round(index * 3753.75);
    const picture = index === 0 ? idr(config, pts) : unit(config, pts);
    const sample = timeline.push(picture, pts);
    if (previous) {
      assert.equal(
        sample.decodeTimestamp,
        previous.decodeTimestamp + previous.duration
      );
    }
    assert.ok(sample.duration === 3753 || sample.duration === 3754);
    assert.equal(sample.presentationTimestamp, pts);
    total += sample.duration;
    previous = sample;
  }
  assert.equal(total, count * 3753.75);
  timeline.finish();
});

test('accepts RTP quantization on either side of a fractional cadence boundary', () => {
  const config = configuration(1, {
    numUnitsInTick: 1001,
    timeScale: 48000,
    fixedFrameRate: true
  });
  for (const quantize of [Math.floor, Math.ceil]) {
    const timeline = createSingleSampleTimeline(config);
    const anchor = 123;
    for (let i = 0; i < 8; i++) {
      const pts = anchor + quantize(i * 3753.75);
      const picture = i === 0 ? idr(config, pts) : unit(config, pts);
      assert.equal(timeline.push(picture, pts).presentationTimestamp, pts);
    }
    timeline.finish();
  }
});

test('rejects unsupported timing rather than guessing a frame rate', () => {
  for (const config of [
    configuration(0, undefined, {
      levelIdc: 99,
      vui: { maxNumReorderFrames: undefined }
    }),
    configuration(0, undefined, { frameMbsOnly: false }),
    configuration(1, {
      numUnitsInTick: 1,
      timeScale: 0xffffffff,
      fixedFrameRate: true
    })
  ]) {
    assert.throws(() => createSingleSampleTimeline(config), /H.264/);
  }
});

test('rejects non-increasing decode times and invalid explicit final durations', () => {
  const config = configuration();
  for (const pts of [0, -1, 0x100000000, NaN, 1.5]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(() => timeline.push(unit(config, 1), pts), /H.264/);
  }
  for (const duration of [0, -1, 1.5, 0x100000000]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(() => timeline.finish(duration), /sample timing/);
  }
});

test('rejects inconsistent fixed cadence, duplicates and excessive reordering', () => {
  const config = configuration(1, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  for (const [offsets, error] of [
    [[0, 3601], /fixed cadence/],
    [[0, 3600, 3600], /Duplicate/],
    [[0, 10800, 14400], /reorder bound/]
  ]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(() => {
      for (const pts of offsets.slice(1)) {
        timeline.push(unit(config, pts), pts);
      }
    }, error);
  }
  const timeline = createSingleSampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  timeline.push(unit(config, 7200), 7200);
  assert.throws(() => timeline.finish(), /Incomplete/);
});

test('requires a new timeline after loss or a source or configuration change', () => {
  const config = configuration();
  const initial = createSingleSampleTimeline(config);
  assert.throws(() => initial.push(unit(config, 0), 0), /IDR/);
  assert.throws(() => initial.push(idr(config, 0), 0), /closed/);
  for (const picture of [
    idr(config, 90000),
    unit(config, 90000, { ssrc: 2 }),
    unit(configuration(), 90000)
  ]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(() => timeline.push(picture, 90000), /new run/);
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(unit(config, 93600), 93600), /closed/);
  }
  const recovered = createSingleSampleTimeline(config);
  recovered.push(idr(config, 90000), 90000);
  assert.deepEqual(
    times(recovered.push(unit(config, 93600), 93600)),
    [90000, 90000, 3600, 0]
  );
});

test('bounds the number of reordered pictures rather than their forward time distance', () => {
  const config = configuration(1, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const timeline = createSingleSampleTimeline(config);
  const order = [0, 5, 1, 2, 3, 4];
  const samples = order.map((index, decodeIndex) => {
    const pts = index * 3600;
    const picture = decodeIndex === 0 ? idr(config, pts) : unit(config, pts);
    return timeline.push(picture, pts);
  });
  assert.deepEqual(
    samples.map((sample) => sample.presentationTimestamp),
    order.map((index) => index * 3600)
  );
  assert.deepEqual(
    samples.map((sample) => sample.decodeTimestamp),
    [-3600, 0, 3600, 7200, 10800, 14400]
  );
  assert.equal(timeline.finish(), undefined);
});

test('rejects composition offsets that do not fit an MP4 track run', () => {
  const cadence = { numUnitsInTick: 50000, timeScale: 9, fixedFrameRate: true };
  const config = configuration(4, cadence);
  const timeline = createSingleSampleTimeline(config);
  const first = timeline.push(idr(config, 0), 0);
  assert.deepEqual(times(first), [0, -4000000000, 1000000000, 4000000000]);
  assert.throws(
    () => timeline.push(unit(config, 2000000000), 2000000000),
    /sample timing/
  );
  assert.equal(timeline.finish(), undefined);

  const max = 0xffffffff;
  const limit = configuration(1, {
    numUnitsInTick: max,
    timeScale: 180000,
    fixedFrameRate: true
  });
  const edge = createSingleSampleTimeline(limit);
  assert.deepEqual(times(edge.push(idr(limit, 0), 0)), [0, -max, max, max]);
});

test('rejects sample ends outside the exact integer timestamp range', () => {
  const config = configuration();
  const timeline = createSingleSampleTimeline(config);
  const limit = Number.MAX_SAFE_INTEGER;
  timeline.push(idr(config, limit - 1), limit - 1);
  assert.deepEqual(times(timeline.push(unit(config, limit), limit)), [
    limit - 1,
    limit - 1,
    1,
    0
  ]);
  assert.throws(() => timeline.finish(1), /sample timing/);
  assert.equal(timeline.finish(1), undefined);

  const fixed = configuration(1, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const reordered = createSingleSampleTimeline(fixed);
  assert.throws(
    () => reordered.push(idr(fixed, limit), limit),
    /sample timing/
  );
  assert.throws(() => reordered.push(idr(fixed, 0), 0), /closed/);
});

test('discards a pending variable-rate sample after an invalid timestamp', () => {
  const config = configuration();
  const timeline = createSingleSampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  assert.throws(() => timeline.push(unit(config, 0), 0), /sample timing/);
  assert.equal(timeline.finish(3600), undefined);
  assert.throws(() => timeline.push(unit(config, 3600), 3600), /closed/);
});

/* The synthetic HRD configuration uses 8-bit delays and a 50 Hz VUI clock. */
const hrdConfiguration = (options = {}) =>
  configuration(
    undefined,
    {
      numUnitsInTick: 1,
      timeScale: 50,
      fixedFrameRate: false,
      ...options.timing
    },
    {
      vui: {
        maxNumReorderFrames: undefined,
        lowDelayHrd: false,
        nalHrd: {
          cpbCount: 1,
          initialCpbRemovalDelayLength: 8,
          cpbRemovalDelayLength: 8,
          dpbOutputDelayLength: 8,
          timeOffsetLength: 0
        },
        ...options.vui
      }
    }
  );

const hrdPicture = (config, pts, removal, output, options = {}) => {
  const { first = false, buffering = false, picStruct } = options;
  const rbsp = [];
  if (buffering) {
    /* SPS zero, initial delay one, offset zero, payload alignment. */
    rbsp.push(0, 3, 0x80, 0x80, 0x40);
  }
  rbsp.push(1, picStruct === undefined ? 2 : 3, removal, output);
  if (picStruct !== undefined) {
    /* Four structure bits, absent clock timestamp, payload alignment. */
    rbsp.push((picStruct << 4) | 0x04);
  }
  rbsp.push(0x80);
  const nal = [6];
  let zeros = 0;
  for (const byte of rbsp) {
    if (zeros === 2 && byte <= 3) {
      nal.push(3);
      zeros = 0;
    }
    nal.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  const picture = first ? idr(config, pts) : unit(config, pts);
  return { ...picture, nalUnits: [Uint8Array.from(nal)] };
};

test('uses HRD output delays and removal intervals for variable-rate reordered pictures', () => {
  const config = hrdConfiguration();
  const timeline = createSingleSampleTimeline(config);
  const input = [
    hrdPicture(config, 0, 0, 4, { first: true, buffering: true }),
    hrdPicture(config, 9000, 2, 7),
    hrdPicture(config, 1800, 5, 0, { buffering: true }),
    hrdPicture(config, 5400, 1, 1)
  ];
  const output = input.map((picture) =>
    timeline.push(picture, picture.timestamp)
  );
  assert.equal(output[0], undefined);
  assert.deepEqual(times(output[1]), [0, -7200, 3600, 7200]);
  assert.deepEqual(times(output[2]), [9000, -3600, 5400, 12600]);
  assert.deepEqual(times(output[3]), [1800, 1800, 1800, 0]);
  assert.deepEqual(times(timeline.finish(3600)), [5400, 3600, 3600, 1800]);
});

test('unwraps the HRD removal counter and anchors after reception starts mid-period', () => {
  const config = hrdConfiguration();
  const timeline = createSingleSampleTimeline(config);
  timeline.push(hrdPicture(config, 0, 254, 2, { first: true }), 0);
  const sample = timeline.push(hrdPicture(config, 1800, 1, 0), 1800);
  assert.deepEqual(times(sample), [0, -3600, 5400, 3600]);
  assert.equal(timeline.finish(), undefined);
});

test('converts fractional HRD ticks without changing RTP presentation timestamps', () => {
  const config = hrdConfiguration({
    timing: { numUnitsInTick: 1001, timeScale: 48000 }
  });
  const timeline = createSingleSampleTimeline(config);
  const tick = 1876.875;
  const outputDelays = [4, 7, 1, 0, 2];
  let previous;
  for (const [index, delay] of outputDelays.entries()) {
    const pts = Math.round((index * 2 + delay) * tick) - Math.round(4 * tick);
    const picture = hrdPicture(config, pts, index * 2, delay, {
      first: index === 0
    });
    const sample = timeline.push(picture, pts);
    if (sample) {
      assert.equal(sample.unit, previous);
      assert.equal(sample.presentationTimestamp, previous.timestamp);
      assert.ok(Math.abs(sample.duration - 2 * tick) < 2);
    }
    previous = picture;
  }
});

test('accepts signalled progressive frames but rejects unsupported HRD picture structures', () => {
  const config = hrdConfiguration({ vui: { picStructPresent: true } });
  const timeline = createSingleSampleTimeline(config);
  /* Frame structure zero, absent clock timestamp, alignment stop bit. */
  timeline.push(hrdPicture(config, 0, 0, 0, { first: true, picStruct: 0 }), 0);
  assert.deepEqual(
    times(
      timeline.push(
        hrdPicture(config, 3600, 2, 0, {
          picStruct: 0
        }),
        3600
      )
    ),
    [0, 0, 3600, 0]
  );
  /* Top field structure one, absent clock timestamp, alignment stop bit. */
  assert.throws(
    () =>
      timeline.push(
        hrdPicture(config, 7200, 4, 0, {
          picStruct: 1
        }),
        7200
      ),
    /picture structure/
  );
  assert.equal(timeline.finish(3600), undefined);
});

test('rejects missing or inconsistent HRD timing without releasing pending samples', () => {
  const config = hrdConfiguration();
  for (const picture of [
    unit(config, 3600),
    hrdPicture(config, 3600, 0, 0),
    hrdPicture(config, 3600, 3, 0),
    hrdPicture(config, 0, 0, 0)
  ]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(hrdPicture(config, 0, 0, 0, { first: true }), 0);
    assert.throws(() => timeline.push(picture, picture.timestamp), /H.264/);
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(picture, picture.timestamp), /closed/);
  }
  assert.throws(
    () =>
      createSingleSampleTimeline(
        hrdConfiguration({
          vui: { lowDelayHrd: undefined }
        })
      ),
    /Unsupported H.264 HRD timing/
  );
});

test('starts a new HRD clock on discontinuity and does not bridge missing pictures', () => {
  const config = hrdConfiguration();
  const timeline = createSingleSampleTimeline(config);
  timeline.push(hrdPicture(config, 0, 0, 2, { first: true }), 0);
  const recovered = hrdPicture(config, 90000, 8, 2, { first: true });
  assert.throws(() => timeline.push(recovered, 90000), /new run/);
  assert.equal(timeline.finish(3600), undefined);
  const next = createSingleSampleTimeline(config);
  next.push(recovered, 90000);
  assert.deepEqual(
    times(next.push(hrdPicture(config, 93600, 10, 2), 93600)),
    [90000, 86400, 3600, 3600]
  );
});

test('rejects accumulated HRD clock error even when adjacent intervals fit', () => {
  const config = hrdConfiguration({
    timing: { numUnitsInTick: 1001, timeScale: 48000 }
  });
  const timeline = createSingleSampleTimeline(config);
  /* Two VUI ticks are 3753.75 RTP ticks. Rounding every interval up
   * independently produces one full tick of error after four intervals.
   */
  timeline.push(hrdPicture(config, 0, 0, 0, { first: true }), 0);
  for (let index = 1; index < 4; index++) {
    const pts = index * 3754;
    assert.equal(
      timeline.push(hrdPicture(config, pts, index * 2, 0), pts).duration,
      3754
    );
  }
  assert.throws(
    () => timeline.push(hrdPicture(config, 15016, 8, 0), 15016),
    /Inconsistent H.264 HRD timing/
  );
  assert.equal(timeline.finish(3600), undefined);
});

test('accepts long fractional HRD runs across counter wraps and buffering periods', () => {
  const config = hrdConfiguration({
    timing: { numUnitsInTick: 1001, timeScale: 48000 }
  });
  for (const quantize of [Math.floor, Math.round, Math.ceil]) {
    const timeline = createSingleSampleTimeline(config);
    const count = 2048;
    let periodStart = 0;
    let last;
    for (let index = 0; index < count; index++) {
      const buffering = index % 257 === 0;
      const removal = ((index - periodStart) * 2) % 256;
      const pts = quantize(index * 3753.75);
      const picture = hrdPicture(config, pts, removal, 0, {
        first: index === 0,
        buffering
      });
      last = timeline.push(picture, pts);
      if (buffering) {
        periodStart = index;
      }
    }
    assert.equal(
      last.decodeTimestamp + last.duration,
      quantize((count - 1) * 3753.75)
    );
    timeline.finish();
  }
});

test('checks the full range of HRD quantization error, not only the first timestamp', () => {
  const config = hrdConfiguration({
    timing: { numUnitsInTick: 1001, timeScale: 48000 }
  });
  const timeline = createSingleSampleTimeline(config);
  timeline.push(hrdPicture(config, 0, 0, 0, { first: true }), 0);
  /* Errors relative to the first picture are -0.75, -0.5, -0.25,
   * zero and 0.25 ticks. The final interval is locally valid, but no
   * single quantization phase can produce this entire sequence.
   */
  for (const [index, pts] of [3753, 7507, 11261, 15015].entries()) {
    timeline.push(hrdPicture(config, pts, (index + 1) * 2, 0), pts);
  }
  assert.throws(
    () => timeline.push(hrdPicture(config, 18769, 10, 0), 18769),
    /Inconsistent H.264 HRD timing/
  );
});

test('prefers signalled reordering bounds over inferred profile defaults', () => {
  const config = configuration(2, undefined, {
    profileIdc: 100,
    profileCompatibility: 0x10
  });
  assert.equal(h264ReorderLimit(config.sps.info), 2);
});

test('infers zero reordering only for the profiles and constraint in Annex E', () => {
  for (const profileIdc of [44, 86, 100, 110, 122, 244]) {
    const config = configuration(0, undefined, {
      profileIdc,
      profileCompatibility: 0x10,
      maxNumRefFrames: 0,
      vui: { maxNumReorderFrames: undefined }
    });
    assert.equal(h264ReorderLimit(config.sps.info), 0);
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.deepEqual(
      times(timeline.push(unit(config, 9000), 9000)),
      [0, 0, 9000, 0]
    );
  }
  for (const profileIdc of [66, 77, 88, 100]) {
    const config = configuration(0, undefined, {
      profileIdc,
      profileCompatibility: profileIdc === 100 ? 0 : 0x10,
      vui: { maxNumReorderFrames: undefined }
    });
    assert.equal(h264ReorderLimit(config.sps.info), 16);
    const timeline = createH264SampleTimeline(config);
    assert.deepEqual(timeline.push(idr(config, 0), 0), []);
    assert.deepEqual(timeline.finish(3600).map(times), [[0, 0, 3600, 0]]);
  }
});

test('infers level bounds from coded dimensions including cropping and level 1b', () => {
  const infer = (options) =>
    h264ReorderLimit(
      configuration(0, undefined, {
        profileIdc: 100,
        profileCompatibility: 0,
        levelIdc: 40,
        codedWidth: 1920,
        codedHeight: 1088,
        width: 1920,
        height: 1080,
        vui: { maxNumReorderFrames: undefined },
        ...options
      }).sps.info
    );
  assert.equal(infer({}), 4);
  assert.equal(infer({ levelIdc: 42 }), 4);
  assert.equal(infer({ levelIdc: 51 }), 16);
  assert.equal(infer({ levelIdc: 62, codedWidth: 8192, codedHeight: 4320 }), 5);
  const small = { codedWidth: 176, codedHeight: 144 };
  assert.equal(infer({ ...small, levelIdc: 9 }), 4);
  assert.equal(
    infer({
      ...small,
      profileIdc: 66,
      levelIdc: 11,
      profileCompatibility: 0x10
    }),
    4
  );
  assert.equal(infer({ ...small, profileIdc: 66, levelIdc: 11 }), 9);
  assert.equal(infer({ ...small, profileIdc: 66, levelIdc: 9 }), undefined);
  assert.equal(infer({ levelIdc: 99 }), undefined);
  assert.equal(infer({ profileIdc: 83 }), undefined);
  assert.throws(() => infer({ levelIdc: 10 }), /decoded picture buffer/);
  assert.throws(() => infer({ maxNumRefFrames: 5 }), /decoded picture buffer/);
});

test('times reordered fixed-rate pictures when the bound is inferred from the level', () => {
  const config = configuration(
    0,
    { numUnitsInTick: 1, timeScale: 50, fixedFrameRate: true },
    {
      profileIdc: 100,
      profileCompatibility: 0,
      levelIdc: 40,
      codedWidth: 1920,
      codedHeight: 1088,
      vui: { maxNumReorderFrames: undefined }
    }
  );
  const timeline = createSingleSampleTimeline(config);
  assert.deepEqual(
    times(timeline.push(idr(config, 0), 0)),
    [0, -14400, 3600, 14400]
  );
  assert.deepEqual(
    times(timeline.push(unit(config, 7200), 7200)),
    [7200, -10800, 3600, 18000]
  );
  assert.deepEqual(
    times(timeline.push(unit(config, 3600), 3600)),
    [3600, -7200, 3600, 10800]
  );
  timeline.finish();
});

test('infers profile defaults even when the VUI is entirely absent', () => {
  const config = configuration();
  const sps = {
    ...config.sps.info,
    profileIdc: 100,
    profileCompatibility: 0x10,
    maxNumRefFrames: 0,
    vui: undefined
  };
  assert.equal(h264ReorderLimit(sps), 0);
  assert.equal(h264ReorderLimit({ ...sps, profileCompatibility: 0 }), 16);
});

test('rejects reference frames when Annex E infers zero decoded picture buffering', () => {
  for (const profileIdc of [44, 86, 100, 110, 122, 244]) {
    const config = configuration(0, undefined, {
      profileIdc,
      profileCompatibility: 0x10,
      maxNumRefFrames: 1,
      vui: { maxNumReorderFrames: undefined }
    });
    assert.throws(
      () => h264ReorderLimit(config.sps.info),
      /decoded picture buffer/
    );
    assert.throws(
      () => createSingleSampleTimeline(config),
      /decoded picture buffer/
    );
    assert.throws(
      () => h264ReorderLimit({ ...config.sps.info, vui: undefined }),
      /decoded picture buffer/
    );
  }
});

test('uses RTP intervals for POC type 2 without a declared fixed cadence', () => {
  for (const vui of [
    { maxNumReorderFrames: 2 },
    { maxNumReorderFrames: undefined }
  ]) {
    const config = configuration(0, undefined, { picOrderCntType: 2, vui });
    assert.ok(h264ReorderLimit(config.sps.info) > 0);
    const timeline = createSingleSampleTimeline(config);
    const clock = createH264PresentationClock();
    const input = [
      idr(config, 0xfffffff0),
      unit(config, 2984),
      unit(config, 11984)
    ];
    assert.equal(timeline.push(input[0], clock(input[0])), undefined);
    const first = timeline.push(input[1], clock(input[1]));
    assert.equal(first.unit, input[0]);
    assert.deepEqual(times(first), [0, 0, 3000, 0]);
    assert.deepEqual(
      times(timeline.push(input[2], clock(input[2]))),
      [3000, 3000, 9000, 0]
    );
    assert.deepEqual(times(timeline.finish(4500)), [12000, 12000, 4500, 0]);
  }
});

test('uses POC type 2 when the SPS has no VUI', () => {
  const original = configuration(0, undefined, { picOrderCntType: 2 });
  const config = {
    ...original,
    sps: { ...original.sps, info: { ...original.sps.info, vui: undefined } }
  };
  const timeline = createSingleSampleTimeline(config);
  assert.equal(timeline.push(idr(config, 0), 0), undefined);
  assert.deepEqual(
    times(timeline.push(unit(config, 9000), 9000)),
    [0, 0, 9000, 0]
  );
  assert.equal(timeline.finish(), undefined);
});

test('rejects non-increasing POC type 2 timestamps and discards pending data', () => {
  const config = configuration(2, undefined, { picOrderCntType: 2 });
  for (const pts of [0, -1]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(
      () => timeline.push(unit(config, pts), pts),
      /Invalid H.264 sample timing/
    );
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(unit(config, 3600), 3600), /closed/);
  }
});

test('retains HRD timing when POC type 2 guarantees output order', () => {
  const original = hrdConfiguration();
  const config = {
    ...original,
    sps: { ...original.sps, info: { ...original.sps.info, picOrderCntType: 2 } }
  };
  const timeline = createSingleSampleTimeline(config);
  assert.equal(
    timeline.push(hrdPicture(config, 0, 0, 2, { first: true }), 0),
    undefined
  );
  assert.deepEqual(
    times(timeline.push(hrdPicture(config, 3600, 2, 2), 3600)),
    [0, -3600, 3600, 3600]
  );
});

test('times the real Baseline SPS with POC type 2 without modifying its metadata', () => {
  const format = parseH264Format(
    'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
  );
  const config = createH264ParameterSetStore(format).resolve(0);
  assert.equal(config.sps.info.picOrderCntType, 2);
  const timeline = createSingleSampleTimeline(config);
  assert.equal(timeline.push(idr(config, 0), 0), undefined);
  assert.deepEqual(
    times(timeline.push(unit(config, 3000), 3000)),
    [0, 0, 3000, 0]
  );
  assert.deepEqual(
    times(timeline.push(unit(config, 12000), 12000)),
    [3000, 3000, 9000, 0]
  );
});

test('keeps inferred DPB validation for POC type 2', () => {
  const config = configuration(0, undefined, {
    picOrderCntType: 2,
    levelIdc: 10,
    codedWidth: 1920,
    codedHeight: 1088,
    vui: { maxNumReorderFrames: undefined }
  });
  assert.throws(
    () => createSingleSampleTimeline(config),
    /decoded picture buffer/
  );
});

test('rejects HRD presentation order inconsistent with POC type 2', () => {
  const config = hrdConfiguration({ vui: { maxNumReorderFrames: 2 } });
  const poc2 = {
    ...config,
    sps: { ...config.sps, info: { ...config.sps.info, picOrderCntType: 2 } }
  };
  /* CPB removal advances by two ticks in both cases. Reducing the
   * output delay can still produce equal or backwards RTP timestamps.
   */
  for (const [pts, outputDelay] of [
    [7200, 4],
    [3600, 2]
  ]) {
    const timeline = createSingleSampleTimeline(poc2);
    timeline.push(hrdPicture(poc2, 0, 0, 4, { first: true }), 0);
    assert.deepEqual(
      times(timeline.push(hrdPicture(poc2, 7200, 2, 6), 7200)),
      [0, -7200, 3600, 7200]
    );
    const picture = hrdPicture(poc2, pts, 4, outputDelay);
    assert.throws(
      () => timeline.push(picture, pts),
      /non-increasing presentation timestamp/
    );
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(picture, pts), /closed/);
  }

  /* POC type 0 can legitimately decode a later picture before a B picture. */
  const reordered = createSingleSampleTimeline(config);
  reordered.push(hrdPicture(config, 0, 0, 4, { first: true }), 0);
  reordered.push(hrdPicture(config, 7200, 2, 6), 7200);
  assert.deepEqual(
    times(reordered.push(hrdPicture(config, 3600, 4, 2), 3600)),
    [7200, -3600, 3600, 10800]
  );
});

/* A picture timing SEI with no HRD delays and a one-byte payload. */
const structureNal = (payload) => Uint8Array.of(6, 1, 1, payload, 0x80);

test('uses variable RTP intervals with signalled progressive picture structure', () => {
  for (const options of [
    { vui: { picStructPresent: true } },
    {
      picOrderCntType: 2,
      vui: { picStructPresent: true, maxNumReorderFrames: undefined }
    }
  ]) {
    const config = configuration(0, undefined, options);
    const timeline = createSingleSampleTimeline(config);
    const nalUnits = [
      structureNal(0x04)
    ]; /* Frame, no clock timestamp, alignment. */
    const first = { ...idr(config, 0), nalUnits };
    assert.equal(timeline.push(first, 0), undefined);
    const sample = timeline.push(unit(config, 3000, { nalUnits }), 3000);
    assert.equal(sample.unit, first);
    assert.deepEqual(times(sample), [0, 0, 3000, 0]);
    assert.deepEqual(
      times(timeline.push(unit(config, 12000, { nalUnits }), 12000)),
      [3000, 3000, 9000, 0]
    );
    assert.deepEqual(times(timeline.finish(4500)), [12000, 12000, 4500, 0]);
  }
});

test('uses fixed cadence for reordered pictures with signalled progressive structure', () => {
  const config = configuration(
    1,
    { numUnitsInTick: 1001, timeScale: 48000, fixedFrameRate: true },
    {
      vui: { picStructPresent: true }
    }
  );
  const timeline = createSingleSampleTimeline(config);
  const nalUnits = [structureNal(0x04)];
  const samples = [0, 7508, 3754].map((pts, index) => {
    const picture =
      index === 0
        ? { ...idr(config, pts), nalUnits }
        : unit(config, pts, { nalUnits });
    return times(timeline.push(picture, pts));
  });
  assert.deepEqual(samples, [
    [0, -3754, 3754, 3754],
    [7508, 0, 3753, 7508],
    [3754, 3753, 3754, 1]
  ]);
  assert.equal(timeline.finish(), undefined);
});

test('requires a supported picture structure in every signalled access unit', () => {
  const config = configuration(0, undefined, {
    vui: { picStructPresent: true }
  });
  /* Valid syntax for structures 1 through 8, with all clock flags zero. */
  const unsupported = [0x14, 0x24, 0x32, 0x42, 0x51, 0x61, 0x72, 0x81];
  const cases = [
    [[], /Missing H.264 picture structure/],
    [[Uint8Array.of(6, 5, 1, 0x11, 0x80)], /Missing H.264 picture structure/],
    ...unsupported.map((payload) => [
      [structureNal(payload)],
      /Unsupported H.264 picture structure/
    ]),
    [[structureNal(0x94)], /Invalid H.264 SEI picture structure/],
    [[structureNal(0x00)], /SEI payload ending/],
    [[Uint8Array.of(6, 1, 2, 0x04, 0x80)], /Truncated H.264 SEI payload/],
    [[structureNal(0x04), structureNal(0x04)], /Duplicate H.264 picture timing/]
  ];
  for (const [nalUnits, error] of cases) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push({ ...idr(config, 0), nalUnits: [structureNal(0x04)] }, 0);
    assert.throws(
      () => timeline.push(unit(config, 3600, { nalUnits }), 3600),
      error
    );
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(unit(config, 7200), 7200), /closed/);
  }
});

test('rejects unsupported structure before returning a fixed-cadence sample', () => {
  const config = configuration(
    1,
    { numUnitsInTick: 1, timeScale: 50, fixedFrameRate: true },
    {
      vui: { picStructPresent: true }
    }
  );
  const timeline = createSingleSampleTimeline(config);
  assert.throws(
    () =>
      timeline.push({ ...idr(config, 0), nalUnits: [structureNal(0x72)] }, 0),
    /Unsupported H.264 picture structure/
  );
  assert.equal(timeline.finish(), undefined);
  assert.throws(() => timeline.push(idr(config, 0), 0), /closed/);
});

test('rejects inconsistent fixed cadence quantization across pictures', () => {
  const config = configuration(1, {
    numUnitsInTick: 1001,
    timeScale: 48000,
    fixedFrameRate: true
  });
  const timeline = createSingleSampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  /* The error range is already 1.25 ticks after these two timestamps. */
  timeline.push(unit(config, 7508), 7508);
  assert.throws(() => timeline.push(unit(config, 3753), 3753), /fixed cadence/);
  assert.equal(timeline.finish(), undefined);
  assert.throws(() => timeline.push(idr(config, 0), 0), /closed/);
});

test('accepts a single fractional clock phase in reordered fixed cadence', () => {
  const config = configuration(2, {
    numUnitsInTick: 1001,
    timeScale: 48000,
    fixedFrameRate: true
  });
  for (const phase of [0, 0.125, 0.5, 0.875]) {
    const timeline = createSingleSampleTimeline(config);
    for (const [decodeIndex, index] of [0, 3, 1, 2, 6, 4, 5].entries()) {
      const pts = Math.floor(phase + index * 3753.75);
      const picture = decodeIndex === 0 ? idr(config, pts) : unit(config, pts);
      assert.equal(timeline.push(picture, pts).presentationTimestamp, pts);
    }
    assert.equal(timeline.finish(), undefined);
  }
});

test('uses actual HRD removal times when low-delay permits late removal', () => {
  const config = hrdConfiguration({ vui: { lowDelayHrd: true } });
  const timeline = createSingleSampleTimeline(config);
  /* Nominal removal intervals are two ticks. The actual removal of the
   * second picture is late by two ticks, and the next picture is late
   * by one tick. The fourth picture returns to the nominal schedule.
   */
  const input = [
    hrdPicture(config, 0, 0, 2, { first: true, buffering: true }),
    hrdPicture(config, 7200, 2, 2),
    hrdPicture(config, 9000, 4, 2),
    hrdPicture(config, 10800, 6, 2)
  ];
  assert.equal(timeline.push(input[0], 0), undefined);
  assert.deepEqual(
    times(timeline.push(input[1], 7200)),
    [0, -3600, 7200, 3600]
  );
  assert.deepEqual(
    times(timeline.push(input[2], 9000)),
    [7200, 3600, 1800, 3600]
  );
  assert.deepEqual(
    times(timeline.push(input[3], 10800)),
    [9000, 5400, 1800, 3600]
  );
  assert.deepEqual(times(timeline.finish(3600)), [10800, 7200, 3600, 3600]);

  const normal = hrdConfiguration();
  const strict = createSingleSampleTimeline(normal);
  strict.push(hrdPicture(normal, 0, 0, 2, { first: true }), 0);
  assert.throws(
    () => strict.push(hrdPicture(normal, 7200, 2, 2), 7200),
    /Inconsistent H.264 HRD timing/
  );
});

test('preserves fractional RTP presentation timestamps with low-delay HRD', () => {
  const config = hrdConfiguration({
    timing: { numUnitsInTick: 1001, timeScale: 48000 },
    vui: { lowDelayHrd: true, picStructPresent: true }
  });
  const timeline = createSingleSampleTimeline(config);
  const tick = 1876.875;
  for (const [index, actual] of [0, 4, 5, 6, 8].entries()) {
    const pts = Math.round(actual * tick);
    const picture = hrdPicture(config, pts, index * 2, 1, {
      first: index === 0,
      picStruct: 0
    });
    const sample = timeline.push(picture, pts);
    if (sample) {
      assert.equal(sample.compositionOffset, Math.round(tick));
      assert.equal(sample.presentationTimestamp, sample.unit.timestamp);
      assert.equal(
        sample.decodeTimestamp + sample.duration,
        pts - Math.round(tick)
      );
    }
  }
});

test('rejects missing timing or non-increasing actual decode times with low-delay HRD', () => {
  const config = hrdConfiguration({ vui: { lowDelayHrd: true } });
  for (const picture of [
    unit(config, 3600),
    hrdPicture(config, 3600, 2, 2),
    hrdPicture(config, 3600, 2, 3)
  ]) {
    const timeline = createSingleSampleTimeline(config);
    timeline.push(hrdPicture(config, 0, 0, 0, { first: true }), 0);
    assert.throws(() => timeline.push(picture, 3600), /H.264 HRD/);
    assert.equal(timeline.finish(3600), undefined);
    assert.throws(() => timeline.push(picture, 3600), /closed/);
  }
});

test('constructs variable-rate reordered timing from presentation intervals', () => {
  const config = configuration(1);
  const timeline = createH264SampleTimeline(config);
  const input = [0, 11000, 3000, 18000, 15000, 26000].map((pts, index) =>
    index === 0 ? idr(config, pts) : unit(config, pts)
  );
  const output = input.flatMap((picture) =>
    timeline.push(picture, picture.timestamp)
  );
  output.push(...timeline.finish(4000));
  assert.deepEqual(
    output.map((sample) => sample.unit),
    input
  );
  assert.deepEqual(output.map(times), [
    [0, 0, 3000, 0],
    [11000, 3000, 4000, 8000],
    [3000, 7000, 8000, -4000],
    [18000, 15000, 8000, 3000],
    [15000, 23000, 3000, -8000],
    [26000, 26000, 4000, 0]
  ]);
  assert.deepEqual(timeline.finish(), []);
});

test('allows more later decoded pictures than the reorder bound', () => {
  const config = configuration(1);
  const timeline = createH264SampleTimeline(config);
  const input = [0, 20000, 1000, 4000, 10000, 15000, 25000, 30000];
  const output = input.flatMap((pts, i) =>
    timeline.push(i === 0 ? idr(config, pts) : unit(config, pts), pts)
  );
  output.push(...timeline.finish(2000));
  assert.deepEqual(
    output.map((sample) => sample.presentationTimestamp),
    input
  );
  const ordered = [...output].sort(
    (a, b) => a.presentationTimestamp - b.presentationTimestamp
  );
  assert.deepEqual(
    ordered.map((sample) => sample.duration),
    [1000, 3000, 6000, 5000, 5000, 5000, 5000, 2000]
  );
  for (let i = 1; i < output.length; i++) {
    assert.equal(
      output[i].decodeTimestamp,
      output[i - 1].decodeTimestamp + output[i - 1].duration
    );
  }
});

test('rejects duplicate timestamps and excessive variable-rate reordering', () => {
  const config = configuration(1);
  for (const sequence of [
    [0, 3000, 3000],
    [0, 9000, 12000, 3000],
    [0, -1]
  ]) {
    const timeline = createH264SampleTimeline(config);
    timeline.push(idr(config, 0), 0);
    assert.throws(() => {
      for (const pts of sequence.slice(1)) {
        timeline.push(unit(config, pts), pts);
      }
    }, /H.264/);
    assert.deepEqual(timeline.finish(3600), []);
    assert.throws(() => timeline.push(unit(config, 15000), 15000), /closed/);
  }
});

test('does not release variable-rate pictures after an untimed final presentation picture', () => {
  const config = configuration(1);
  const timeline = createH264SampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  timeline.push(unit(config, 10000), 10000);
  const first = timeline.push(unit(config, 3000), 3000);
  assert.deepEqual(first.map(times), [[0, 0, 3000, 0]]);
  assert.deepEqual(timeline.finish(), []);
});

test('discards queued variable-rate pictures on interruption', () => {
  const config = configuration(2);
  const timeline = createH264SampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  timeline.push(unit(config, 9000), 9000);
  timeline.abort();
  assert.deepEqual(timeline.finish(3600), []);
  assert.throws(() => timeline.push(unit(config, 3600), 3600), /closed/);
});

test('bounds variable-rate storage by picture count and retained bytes', () => {
  const config = configuration(1);
  const count = createH264SampleTimeline(config);
  count.push(idr(config, 0), 0);
  count.push(unit(config, 1000000), 1000000);
  for (let pts = 1; pts <= 255; pts++) {
    count.push(unit(config, pts), pts);
  }
  assert.throws(() => count.push(unit(config, 256), 256), /storage limits/);
  assert.deepEqual(count.finish(3600), []);

  const bytes = createH264SampleTimeline(config);
  const nalUnits = [new Uint8Array(32 * 1024 * 1024)];
  bytes.push({ ...idr(config, 0), nalUnits }, 0);
  assert.throws(
    () =>
      bytes.push(unit(config, 3600, { nalUnits: [Uint8Array.of(1)] }), 3600),
    /storage limits/
  );
  assert.deepEqual(bytes.finish(3600), []);
});

test('uses declared non-reordered cadence for the final sample at a clean end', () => {
  for (const timing of [
    { numUnitsInTick: 1, timeScale: 50, fixedFrameRate: true },
    { numUnitsInTick: 1001, timeScale: 48000, fixedFrameRate: true }
  ]) {
    const config = configuration(0, timing);
    const timeline = createH264SampleTimeline(config);
    const interval = (180000 * timing.numUnitsInTick) / timing.timeScale;
    const input = [0, Math.round(interval), Math.round(2 * interval)];
    const output = input.flatMap((pts, index) =>
      timeline.push(index === 0 ? idr(config, pts) : unit(config, pts), pts)
    );
    output.push(...timeline.finish());
    assert.equal(output.length, input.length);
    assert.deepEqual(times(output.at(-1)), [
      input[2],
      input[2],
      Math.round(interval),
      0
    ]);
  }

  const single = configuration(0, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const timeline = createH264SampleTimeline(single);
  timeline.push(idr(single, 0), 0);
  assert.deepEqual(timeline.finish().map(times), [[0, 0, 3600, 0]]);
});

test('does not infer a final duration from an inconsistent declared cadence', () => {
  const config = configuration(0, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const timeline = createH264SampleTimeline(config);
  timeline.push(idr(config, 0), 0);
  assert.deepEqual(timeline.push(unit(config, 3000), 3000).map(times), [
    [0, 0, 3000, 0]
  ]);
  assert.deepEqual(timeline.push(unit(config, 6600), 6600).map(times), [
    [3000, 3000, 3600, 0]
  ]);
  assert.deepEqual(timeline.finish(), []);
});

test('prefers a known final duration and does not infer one after abort', () => {
  const config = configuration(0, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const clean = createH264SampleTimeline(config);
  clean.push(idr(config, 0), 0);
  assert.deepEqual(clean.finish(9000).map(times), [[0, 0, 9000, 0]]);
  const interrupted = createH264SampleTimeline(config);
  interrupted.push(idr(config, 0), 0);
  interrupted.abort();
  assert.deepEqual(interrupted.finish(), []);
});

test('preserves PTS and prevents decode overlap when a run has a larger decode lead', () => {
  const firstConfig = configuration(0);
  const nextConfig = configuration(2, {
    numUnitsInTick: 1,
    timeScale: 50,
    fixedFrameRate: true
  });
  const timeline = createH264TrackTimeline();
  const anchor = 0xfffffff0;
  timeline.push(idr(firstConfig, anchor));
  const [first] = timeline.push(unit(firstConfig, (anchor + 3600) >>> 0));
  assert.deepEqual(times(first), [0, 0, 3600, 0]);
  assert.equal(first.startsRun, true);

  /* The new run would start decoding at -3600 without a track shift.
   * Keep its PTS at 3600 and place its first decode time at 3600.
   */
  const output = [
    ...timeline.push(idr(nextConfig, (anchor + 3600) >>> 0)),
    ...timeline.push(unit(nextConfig, (anchor + 10800) >>> 0)),
    ...timeline.push(unit(nextConfig, (anchor + 7200) >>> 0))
  ];
  assert.deepEqual(output.map(times), [
    [3600, 3600, 3600, 0],
    [10800, 7200, 3600, 3600],
    [7200, 10800, 3600, -3600]
  ]);
  assert.deepEqual(
    output.map((sample) => sample.startsRun),
    [true, false, false]
  );
  assert.deepEqual(timeline.finish(), []);
});

test('preserves a real forward gap between track timing runs', () => {
  const config = configuration(0);
  const timeline = createH264TrackTimeline();
  timeline.push(idr(config, 0));
  timeline.push(unit(config, 3600));
  timeline.abortRun();
  assert.deepEqual(timeline.push(idr(config, 90000)), []);
  const [next] = timeline.push(unit(config, 93600));
  assert.deepEqual(times(next), [90000, 90000, 3600, 0]);
  assert.equal(next.startsRun, true);
});

test('rejects overlapping presentation runs and recovers at a later IDR', () => {
  const config = configuration(0);
  const timeline = createH264TrackTimeline();
  timeline.push(idr(config, 0));
  timeline.push(unit(config, 3600));
  assert.throws(
    () => timeline.push(idr(config, 1000)),
    /overlaps a preceding run/
  );
  assert.throws(() => timeline.push(unit(config, 7200)), /start with an IDR/);
  timeline.push(idr(config, 9000));
  const [next] = timeline.push(unit(config, 12600));
  assert.deepEqual(times(next), [9000, 9000, 3600, 0]);
  assert.equal(next.startsRun, true);
});

test('requires a new media timeline when the RTP source changes', () => {
  const config = configuration(0);
  const timeline = createH264TrackTimeline();
  timeline.push(idr(config, 0));
  assert.throws(
    () => timeline.push({ ...idr(config, 0), ssrc: 2 }),
    /source change/
  );
  assert.deepEqual(timeline.finish(3600), []);
  assert.throws(() => timeline.push(idr(config, 0)), /closed/);
});

test('aborts pending timing after an error and marks the next IDR as a new run', () => {
  const config = configuration(0);
  const timeline = createH264TrackTimeline();
  timeline.push(idr(config, 0));
  timeline.push(unit(config, 3600));
  assert.throws(() => timeline.push(unit(config, 3000)), /sample timing/);
  /* The assembler did not observe this timing error. */
  timeline.push(unit(config, 9000, { isIdr: true }));
  const [sample] = timeline.finish(3600);
  assert.deepEqual(times(sample), [9000, 9000, 3600, 0]);
  assert.equal(sample.startsRun, true);
  assert.equal(sample.unit.discontinuity, false);
  assert.throws(() => timeline.push(idr(config, 0)), /closed/);
});

test('enforces known reordering restrictions independently of HRD timing', () => {
  for (const reorder of [0, 1]) {
    const config = hrdConfiguration({ vui: { maxNumReorderFrames: reorder } });
    const timeline = createH264SampleTimeline(config);
    timeline.push(hrdPicture(config, 0, 0, 4, { first: true }), 0);
    timeline.push(hrdPicture(config, 9000, 2, 7), 9000);
    if (reorder === 0) {
      assert.throws(
        () => timeline.push(hrdPicture(config, 1800, 5, 0), 1800),
        /non-increasing presentation timestamp/
      );
    } else {
      timeline.push(hrdPicture(config, 10800, 4, 6), 10800);
      assert.throws(
        () => timeline.push(hrdPicture(config, 5400, 5, 2), 5400),
        /reorder bound/
      );
    }
    assert.deepEqual(timeline.finish(3600), []);
  }
});

test('does not use HRD decode duration as a presentation boundary across runs', () => {
  const config = hrdConfiguration();
  const timeline = createH264TrackTimeline();
  const output = [
    hrdPicture(config, 0, 0, 4, { first: true }),
    hrdPicture(config, 9000, 2, 7),
    hrdPicture(config, 1800, 5, 0),
    hrdPicture(config, 5400, 6, 1)
  ].flatMap((picture) => timeline.push(picture));
  assert.equal(output[1].presentationTimestamp + output[1].duration, 14400);
  timeline.push(hrdPicture(config, 12600, 0, 0, { first: true }));
  const [next] = timeline.push(hrdPicture(config, 16200, 2, 0));
  assert.deepEqual(times(next), [12600, 12600, 3600, 0]);
  assert.equal(next.startsRun, true);
});
