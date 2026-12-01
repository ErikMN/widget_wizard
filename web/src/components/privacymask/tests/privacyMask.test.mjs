import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let utils;
let api;

before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  utils = await server.ssrLoadModule(
    '/src/components/privacymask/privacyMaskUtils.ts'
  );
  api = await server.ssrLoadModule(
    '/src/components/privacymask/privacyMaskApi.ts'
  );
});

after(async () => {
  await server?.close();
});

const frame = { source: 0, width: 1920, height: 1080 };

test('maps reference points to rotated streams like the device does', () => {
  /* Values reported by a device for the same mask at each rotation */
  const point = { x: 948, y: 314 };
  assert.deepEqual(utils.referenceToStream(point, frame, 90, 1080, 1920), {
    x: 766,
    y: 948
  });
  assert.deepEqual(utils.referenceToStream(point, frame, 180, 1920, 1080), {
    x: 972,
    y: 766
  });
  assert.deepEqual(utils.referenceToStream(point, frame, 270, 1080, 1920), {
    x: 314,
    y: 972
  });
});

test('right half of the sensor becomes the top half at 270 degrees', () => {
  const big = { source: 0, width: 3840, height: 2160 };
  const mapped = [
    { x: 1920, y: 0 },
    { x: 3839, y: 2159 }
  ].map((p) => utils.referenceToStream(p, big, 270, 1080, 1920));
  assert.ok(mapped.every((p) => p.y <= 960));
});

test('stream to reference round-trips and scales to the stream size', () => {
  const original = { x: 400, y: 200 };
  for (const rotation of [0, 90, 180, 270]) {
    const size = utils.getRotatedSize(frame, rotation);
    const streamW = size.width / 2;
    const streamH = size.height / 2;
    const stream = utils.referenceToStream(
      original,
      frame,
      rotation,
      streamW,
      streamH
    );
    assert.deepEqual(
      utils.streamToReference(stream, frame, rotation, streamW, streamH),
      original,
      `rotation ${rotation}`
    );
  }
});

test('non-matching aspect ratios are a center crop of the sensor', () => {
  const big = { source: 0, width: 3840, height: 2160 };
  /* A 640x480 stream from a 3840x2160 sensor shows x coordinates 480 to 3360 */
  const corner = utils.referenceToStream({ x: 1280, y: 720 }, big, 0, 640, 480);
  assert.ok(Math.abs(corner.x - (800 * 640) / 2880) < 1e-9);
  assert.ok(Math.abs(corner.y - 160) < 1e-9);
  assert.deepEqual(utils.streamToReference({ x: 0, y: 0 }, big, 0, 640, 480), {
    x: 480,
    y: 0
  });
  /* Rotated portrait sensor shown in a 4:3 landscape-cropped portrait stream */
  assert.deepEqual(utils.streamToReference({ x: 0, y: 0 }, big, 90, 480, 640), {
    x: 480,
    y: 2159
  });
});

test('moving is limited to the visible part of a cropped stream', () => {
  const big = { source: 0, width: 3840, height: 2160 };
  const bounds = utils.getVisibleBounds(big, 0, 640, 480);
  assert.deepEqual(bounds, { minX: 480, minY: 0, maxX: 3359, maxY: 2159 });

  const inside = [
    { x: 1000, y: 100 },
    { x: 1200, y: 100 },
    { x: 1200, y: 300 }
  ];
  /* Cannot be dragged past the crop edge */
  assert.equal(utils.translatePolygon(inside, -900, 0, bounds)[0].x, 480);

  /* Already partly outside: may move inward, but not further out */
  const outside = [
    { x: 0, y: 100 },
    { x: 1280, y: 100 },
    { x: 1280, y: 300 }
  ];
  assert.equal(utils.translatePolygon(outside, -100, 0, bounds)[0].x, 0);
  assert.equal(utils.translatePolygon(outside, 100, 0, bounds)[0].x, 100);
});

test('stream to reference clamps points inside the image', () => {
  assert.deepEqual(
    utils.streamToReference({ x: 1920, y: 1080 }, frame, 0, 1920, 1080),
    { x: 1919, y: 1079 }
  );
});

test('parses listpxjson and prefers the complete polygon', () => {
  const masks = utils.parseMaskList({
    listpx: [
      {
        id: 3,
        name: 'Door',
        enabled: false,
        zoomlowlimit: 0,
        all_position: [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
          { x: 5, y: 6 }
        ],
        position: [{ x: 1, y: 2 }]
      }
    ]
  });
  assert.deepEqual(masks, [
    {
      id: 3,
      name: 'Door',
      enabled: false,
      zoomLowLimit: 0,
      points: [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
        { x: 5, y: 6 }
      ]
    }
  ]);
  assert.equal(utils.parseMaskList({ nope: [] }), null);
});

test('picks the largest resolution as reference frame', () => {
  assert.deepEqual(utils.getMaxResolution('1920x1080,3840x2160,640x480'), {
    width: 3840,
    height: 2160
  });
});

test('generates the next free mask name', () => {
  assert.equal(utils.generateMaskName(['Mask 1', 'Mask 3']), 'Mask 4');
  assert.equal(utils.generateMaskName(['Door']), 'Mask 2');
});

test('add sends reference frame params and surfaces CGI errors', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    return new Response(
      'Error:\nprivacy_mask: 0103 Max number of corners exceeded\n'
    );
  });

  await assert.rejects(
    api.apiAddPrivacyMask({ source: 0, width: 3840, height: 2160 }, 'Mask 1', [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
      { x: 5, y: 6 }
    ]),
    { message: '0103 Max number of corners exceeded' }
  );

  const params = new URL(urls[0], 'http://camera').searchParams;
  assert.equal(params.get('action'), 'add');
  assert.equal(params.get('imagesource'), '0');
  assert.equal(params.get('imagerotation'), '0');
  assert.equal(params.get('imageresolution'), '3840x2160');
  assert.equal(params.get('name'), 'Mask 1');
  assert.equal(params.get('pxpolygon'), '1,2:3,4:5,6');
});

test('enable toggles the MaskWindows parameter by mask id', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    return new Response('OK');
  });

  await api.apiSetPrivacyMaskEnabled(0, 6, false);

  const params = new URL(urls[0], 'http://camera').searchParams;
  assert.equal(
    params.get('root.Image.I0.Overlay.MaskWindows.M6.Enabled'),
    'no'
  );
});

test('reads only pan, tilt and zoom from the requested PTZ channel', async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = new URL(url, 'http://camera');
    assert.equal(request.pathname, '/axis-cgi/com/ptz.cgi');
    assert.equal(request.searchParams.get('query'), 'position');
    assert.equal(request.searchParams.get('camera'), '2');
    assert.equal(options.signal, controller.signal);
    return new Response(
      'pan=-58.63\r\ntilt=-26.94\r\nzoom=1\r\nfocus=9000\r\nautofocus=on\r\n'
    );
  });
  assert.deepEqual(await api.apiGetPtzPosition('2', controller.signal), {
    pan: -58.63,
    tilt: -26.94,
    zoom: 1
  });
});

test('rejects failed or incomplete PTZ position responses', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const body of [
    'pan=1\ntilt=2',
    'pan=\ntilt=2\nzoom=1',
    'pan=NaN\ntilt=2\nzoom=1',
    '<html>Login required</html>',
    'Error:\nPTZ not available'
  ]) {
    fetch.mock.mockImplementation(async () => new Response(body));
    await assert.rejects(api.apiGetPtzPosition('1'));
  }
  fetch.mock.mockImplementation(
    async () => new Response('Unauthorized', { status: 401 })
  );
  await assert.rejects(api.apiGetPtzPosition('1'), /HTTP 401/);
});

test('bounds ordinary mask requests and does not retry timed out writes', async (t) => {
  const controller = new AbortController();
  const timeout = t.mock.method(
    AbortSignal,
    'timeout',
    () => controller.signal
  );
  const fetch = t.mock.method(globalThis, 'fetch', (_url, options) => {
    assert.equal(options.signal, controller.signal);
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(options.signal.reason);
      });
    });
  });
  const result = assert.rejects(api.apiAddPrivacyMask(frame, 'Door', []));
  controller.abort(new Error('Request timed out'));
  await result;
  assert.equal(timeout.mock.calls[0].arguments[0], 10000);
  assert.equal(fetch.mock.callCount(), 1);
});

test('remove includes the selected image source', async (t) => {
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('')
  );
  await api.apiRemovePrivacyMask(1, 'Door');
  const params = new URL(fetch.mock.calls[0].arguments[0], 'http://camera')
    .searchParams;
  assert.equal(params.get('action'), 'remove');
  assert.equal(params.get('imagesource'), '1');
  assert.equal(params.get('name'), 'Door');
});

test('update sends off-screen polygon coordinates unchanged', async (t) => {
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('')
  );
  await api.apiUpdatePrivacyMask(frame, 'Door', [
    { x: -120, y: 100 },
    { x: 400, y: 200 },
    { x: 2100, y: 1200 }
  ]);
  const params = new URL(fetch.mock.calls[0].arguments[0], 'http://camera')
    .searchParams;
  assert.equal(params.get('pxpolygon'), '-120,100:400,200:2100,1200');
});
