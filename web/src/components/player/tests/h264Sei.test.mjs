import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let readH264TimingSei;
let parseH264Format;
let createH264ParameterSetStore;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  const base = '/src/components/player/native/rtsp/h264';
  ({ readH264TimingSei } = await server.ssrLoadModule(base + '/h264Sei.ts'));
  ({ parseH264Format } = await server.ssrLoadModule(base + '/h264Format.ts'));
  ({ createH264ParameterSetStore } = await server.ssrLoadModule(
    base + '/h264Configuration.ts'
  ));
});

after(async () => {
  await server?.close();
});

const bits = (value, width) => value.toString(2).padStart(width, '0');
const ue = (value) => {
  const code = (value + 1).toString(2);
  return '0'.repeat(code.length - 1) + code;
};

/* A payload has its own alignment bits, separate from the RBSP stop byte. */
const payload = (syntax) => {
  if (syntax.length % 8) {
    syntax = (syntax + '1').padEnd(Math.ceil(syntax.length / 8) * 8, '0');
  }
  const result = [];
  for (let i = 0; i < syntax.length; i += 8) {
    result.push(parseInt(syntax.slice(i, i + 8), 2));
  }
  return result;
};

const header = (value) => [
  ...Array(Math.floor(value / 255)).fill(255),
  value % 255
];
const message = (type, data) => [
  ...header(type),
  ...header(data.length),
  ...data
];
const sei = (...messages) => {
  const result = [6];
  let zeros = 0;
  for (const byte of [...messages.flat(), 0x80]) {
    if (zeros === 2 && byte <= 3) {
      result.push(3);
      zeros = 0;
    }
    result.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(result);
};

const hrd = (options = {}) => ({
  cpbCount: 1,
  initialCpbRemovalDelayLength: 8,
  cpbRemovalDelayLength: 8,
  dpbOutputDelayLength: 8,
  timeOffsetLength: 0,
  ...options
});

/* Keep real decoder configuration bytes and vary only the SEI context. */
const unit = (nalUnits, vui = {}, spsId = 0) => {
  const format = parseH264Format(
    'sprop-parameter-sets=Z0LACtolsBEAAAMAAQAAAwAUjxImoA==,aM4PyA=='
  );
  const configuration = createH264ParameterSetStore(format).resolve(0);
  return {
    nalUnits,
    configuration: {
      ...configuration,
      sps: {
        ...configuration.sps,
        info: {
          ...configuration.sps.info,
          id: spsId,
          vui: { picStructPresent: false, ...vui }
        }
      }
    }
  };
};

test('reads buffering period and picture timing using the selected SPS', () => {
  const buffering = message(
    0,
    payload(
      ue(3) +
        bits(200, 8) +
        bits(12, 8) +
        bits(190, 8) +
        bits(22, 8) +
        bits(150, 8) +
        bits(0, 8)
    )
  );
  const picture = message(1, [0, 8]);
  const result = readH264TimingSei(
    unit(
      [sei(buffering, picture)],
      {
        nalHrd: hrd({ cpbCount: 2 }),
        vclHrd: hrd()
      },
      3
    )
  );
  assert.deepEqual(result.bufferingPeriod, {
    spsId: 3,
    nal: [
      { delay: 200, offset: 12 },
      { delay: 190, offset: 22 }
    ],
    vcl: [{ delay: 150, offset: 0 }]
  });
  assert.deepEqual(result.pictureTiming, {
    cpbRemovalDelay: 0,
    dpbOutputDelay: 8,
    picStruct: undefined
  });
});

test('retains unsigned 32-bit delays after removing emulation prevention', () => {
  const buffering = message(
    0,
    payload(ue(0) + bits(0xffffffff, 32) + bits(0, 32))
  );
  const picture = message(1, [0, 0, 0, 1, 255, 255, 255, 255]);
  const result = readH264TimingSei(
    unit([sei(buffering), sei(picture)], {
      vclHrd: hrd({
        initialCpbRemovalDelayLength: 32,
        cpbRemovalDelayLength: 32,
        dpbOutputDelayLength: 32
      })
    })
  );
  assert.deepEqual(result.bufferingPeriod.vcl, [
    { delay: 0xffffffff, offset: 0 }
  ]);
  assert.equal(result.pictureTiming.cpbRemovalDelay, 1);
  assert.equal(result.pictureTiming.dpbOutputDelay, 0xffffffff);
});

test('skips extended payload types and lengths including embedded stop bytes', () => {
  const unknown = message(
    510,
    Array.from({ length: 511 }, (_, i) => i % 256)
  );
  const result = readH264TimingSei(
    unit([sei(unknown, message(1, [4, 2])), Uint8Array.of(0x65, 1)], {
      nalHrd: hrd()
    })
  );
  assert.equal(result.bufferingPeriod, undefined);
  assert.equal(result.pictureTiming.cpbRemovalDelay, 4);
  assert.equal(result.pictureTiming.dpbOutputDelay, 2);
  assert.deepEqual(readH264TimingSei(unit([sei(unknown)])), {
    bufferingPeriod: undefined,
    pictureTiming: undefined
  });
});

test('reads every picture structure with its specified clock timestamp count', () => {
  const counts = [1, 1, 1, 2, 2, 3, 3, 2, 3];
  for (const [picStruct, count] of counts.entries()) {
    const picture = message(1, payload(bits(picStruct, 4) + '0'.repeat(count)));
    const result = readH264TimingSei(
      unit([sei(picture)], { picStructPresent: true })
    );
    assert.deepEqual(result.pictureTiming, {
      cpbRemovalDelay: undefined,
      dpbOutputDelay: undefined,
      picStruct
    });
  }
});

test('consumes full and partial clock timestamps without using them as media time', () => {
  const prefix = '00' + '0' + bits(6, 5);
  const suffix = '00' + bits(25, 8);
  const full = prefix + '1' + suffix + bits(59, 6) + bits(58, 6) + bits(23, 5);
  const partial = prefix + '0' + suffix + '1' + bits(12, 6) + '0';
  const absent = prefix + '0' + suffix + '0';
  const syntax =
    bits(5, 4) +
    '1' +
    full +
    bits(0xffffff, 24) +
    '1' +
    partial +
    bits(1, 24) +
    '1' +
    absent +
    bits(0, 24);
  assert.equal(
    readH264TimingSei(
      unit([sei(message(1, payload(syntax)))], {
        picStructPresent: true
      })
    ).pictureTiming.picStruct,
    5
  );
  const withHrd =
    bits(0, 8) + bits(0, 8) + bits(0, 4) + '1' + full + bits(3, 3);
  assert.equal(
    readH264TimingSei(
      unit([sei(message(1, payload(withHrd)))], {
        picStructPresent: true,
        nalHrd: hrd({ timeOffsetLength: 3 })
      })
    ).pictureTiming.picStruct,
    0
  );
});

test('distinguishes absent timing messages from zero delays', () => {
  assert.deepEqual(readH264TimingSei(unit([], { nalHrd: hrd() })), {
    bufferingPeriod: undefined,
    pictureTiming: undefined
  });
  const zero = readH264TimingSei(
    unit([sei(message(1, [0, 0]))], { nalHrd: hrd() })
  );
  assert.equal(zero.pictureTiming.cpbRemovalDelay, 0);
  assert.equal(zero.pictureTiming.dpbOutputDelay, 0);
});

test('rejects timing messages without the required SPS signalling', () => {
  const buffering = sei(message(0, payload(ue(0))));
  const picture = sei(message(1, []));
  for (const vui of [{}, { picStructPresent: true }]) {
    assert.throws(
      () => readH264TimingSei(unit([buffering], vui)),
      /requires HRD/
    );
  }
  assert.throws(
    () => readH264TimingSei(unit([picture])),
    /requires HRD or picture structure/
  );
  assert.throws(
    () => readH264TimingSei(unit([picture], { nalHrd: hrd() })),
    /bit field/
  );
  assert.throws(
    () => readH264TimingSei(unit([picture], { picStructPresent: true })),
    /bit field/
  );
});

test('rejects malformed SEI NAL headers, payload lengths and trailing bits', () => {
  for (const nal of [
    Uint8Array.of(0x66, 1, 0, 0x80),
    Uint8Array.of(6, 1, 0, 0),
    Uint8Array.of(6, 255, 0x80),
    Uint8Array.of(6, 1, 255, 0x80),
    Uint8Array.of(6, 5, 3, 1, 0x80),
    Uint8Array.of(6, 5, 3, 0, 0, 1, 0x80),
    Uint8Array.of(6, 5, 3, 0, 0, 3, 4, 0x80)
  ]) {
    assert.throws(() => readH264TimingSei(unit([nal])), /H.264/);
  }
});

test('rejects invalid buffering period context, zero delay and incomplete delays', () => {
  const context = { nalHrd: hrd() };
  for (const data of [
    payload(ue(1) + bits(1, 8) + bits(0, 8)),
    payload(ue(0) + bits(0, 8) + bits(0, 8)),
    payload(ue(0) + bits(1, 8))
  ]) {
    assert.throws(
      () => readH264TimingSei(unit([sei(message(0, data))], context)),
      /H.264/
    );
  }
});

test('rejects truncated picture timing and invalid payload alignment', () => {
  for (const data of [[1], [1, 2, 0x80]]) {
    assert.throws(
      () =>
        readH264TimingSei(
          unit([sei(message(1, data))], {
            nalHrd: hrd()
          })
        ),
      /H.264/
    );
  }
  for (const data of [[0x90], [0x00], [0x07], [0x0c]]) {
    assert.throws(
      () =>
        readH264TimingSei(
          unit([sei(message(1, data))], {
            picStructPresent: true
          })
        ),
      /H.264/
    );
  }
});

test('rejects duplicate and out-of-order timing messages across NAL units', () => {
  const buffering = sei(message(0, payload(ue(0) + bits(1, 8) + bits(0, 8))));
  const picture = sei(message(1, [1, 2]));
  for (const nalUnits of [
    [buffering, buffering],
    [picture, picture],
    [picture, buffering]
  ]) {
    assert.throws(
      () => readH264TimingSei(unit(nalUnits, { nalHrd: hrd() })),
      /H.264/
    );
  }
});

test('requires the buffering period to precede unrelated SEI messages', () => {
  const buffering = message(0, payload(ue(0) + bits(1, 8) + bits(0, 8)));
  const other = message(5, Array(16).fill(0x11));
  const context = { nalHrd: hrd() };
  for (const nalUnits of [
    [sei(other, buffering)],
    [sei(other), sei(buffering)]
  ]) {
    assert.throws(
      () => readH264TimingSei(unit(nalUnits, context)),
      /buffering period message order/
    );
  }
  for (const nalUnits of [
    [sei(buffering, other)],
    [sei(buffering), sei(other)]
  ]) {
    assert.equal(
      readH264TimingSei(unit(nalUnits, context)).bufferingPeriod.nal[0].delay,
      1
    );
  }
});
