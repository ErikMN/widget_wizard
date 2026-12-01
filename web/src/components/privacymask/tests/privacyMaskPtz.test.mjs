import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

let server;
let dom;
let testing;
let usePtzMoveRefresh;
let ptz;
let PrivacyMaskCanvas;
let usePTZControl;
let PtzCrosshairControl;
let React;
let MemoryRouter;
let nextChannel = 0;

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true
  });
  for (const key of ['window', 'document', 'navigator']) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key]
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  testing = await import('@testing-library/react');
  React = await import('react');
  ({ MemoryRouter } = await import('react-router-dom'));
  server = await createServer({
    configFile: false,
    plugins: [
      {
        name: 'privacy-mask-canvas-test-context',
        enforce: 'pre',
        resolveId(source, importer) {
          const keyboard = importer?.endsWith('/usePTZControl.tsx');
          const crosshair = importer?.endsWith('/PtzCrosshairControl.tsx');
          if (keyboard || crosshair) {
            if (source.endsWith('/ParametersContext'))
              return '\0ptz-test:parameters';
            if (source.endsWith('/AppContext')) {
              return keyboard ? '\0ptz-test:channel' : '\0ptz-test:settings';
            }
          }
          if (keyboard) {
            if (source.endsWith('/OnScreenMessageContext'))
              return '\0ptz-test:messages';
          }
          if (!importer?.endsWith('/PrivacyMaskCanvas.tsx')) return null;
          if (source === './PrivacyMaskContext') return '\0ptz-test:context';
          if (source === '../context/AppContext') return '\0ptz-test:settings';
          return null;
        },
        load(id) {
          if (id === '\0ptz-test:parameters') {
            return 'export const useParameters = () => ({ parameters: globalThis.__ptzControlTest.parameters });';
          }
          if (id === '\0ptz-test:channel') {
            return 'export const useChannelContext = () => globalThis.__ptzControlTest.channel;';
          }
          if (id === '\0ptz-test:messages') {
            return 'export const useOnScreenMessage = () => ({ showMessage() {} });';
          }
          if (id === '\0ptz-test:context') {
            return 'export const usePrivacyMaskContext = () => globalThis.__privacyCanvasTest;';
          }
          if (id === '\0ptz-test:settings') {
            return `export const useAppSettingsContext = () => ({
              appSettings: { bboxColor: 'yellow', bboxThickness: 'medium', bboxLabel: true }
            });`;
          }
          return null;
        }
      }
    ],
    server: { middlewareMode: true }
  });
  ({ usePtzMoveRefresh } = await server.ssrLoadModule(
    '/src/components/privacymask/usePtzMoveRefresh.ts'
  ));
  ptz = await server.ssrLoadModule('/src/helpers/ptzControl.ts');
  ({ usePTZControl } = await server.ssrLoadModule(
    '/src/helpers/usePTZControl.tsx'
  ));
  ({ default: PtzCrosshairControl } = await server.ssrLoadModule(
    '/src/components/PtzCrosshairControl.tsx'
  ));
  ({ default: PrivacyMaskCanvas } = await server.ssrLoadModule(
    '/src/components/privacymask/PrivacyMaskCanvas.tsx'
  ));
});

afterEach(() => {
  testing.cleanup();
  delete globalThis.__privacyCanvasTest;
  delete globalThis.__ptzControlTest;
});
after(async () => {
  await server?.close();
  dom?.window.close();
});

const positionResponse = (pan = 0, tilt = 0, zoom = 1) =>
  new Response(`pan=${pan}\ntilt=${tilt}\nzoom=${zoom}\n`);

function deferred() {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function renderKeyboard() {
  return testing.renderHook(() => usePTZControl(), {
    wrapper: ({ children }) =>
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/privacymasks'] },
        children
      )
  });
}

function setup(t, position = async () => positionResponse()) {
  const timers = new Map();
  let timerId = 0;
  t.mock.method(window, 'setTimeout', (callback, delay) => {
    timers.set(++timerId, { callback, delay });
    return timerId;
  });
  t.mock.method(window, 'clearTimeout', (id) => timers.delete(id));
  const responses = { position, command: async () => new Response('') };
  const fetch = t.mock.method(globalThis, 'fetch', (url, options) =>
    responses[url.includes('query=position') ? 'position' : 'command'](
      url,
      options
    )
  );
  const refresh = t.mock.fn(async () => {});
  const onError = t.mock.fn();
  const onMovingChange = t.mock.fn();
  const props = {
    enabled: true,
    channel: String(++nextChannel),
    refresh,
    onError,
    onMovingChange
  };
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: false
  });

  return {
    timers,
    responses,
    fetch,
    refresh,
    onError,
    onMovingChange,
    props,
    positionCalls: () =>
      fetch.mock.calls.filter(({ arguments: [url] }) =>
        url.includes('query=position')
      ),
    async render(overrides = {}) {
      let hook;
      await testing.act(async () => {
        hook = testing.renderHook((options) => usePtzMoveRefresh(options), {
          initialProps: { ...props, ...overrides }
        });
      });
      return hook;
    },
    async move(pan, tilt = 0, channel = props.channel) {
      await testing.act(async () => {
        ptz.sendPtzMove(pan, tilt, channel);
      });
    },
    async zoom(speed) {
      await testing.act(async () => {
        ptz.sendPtzZoom(speed, props.channel);
      });
    },
    async nextPosition() {
      const [id, timer] =
        [...timers].find(([, timer]) => timer.delay === 100) ?? [];
      assert.ok(timer, 'a bounded settling check should be pending');
      timers.delete(id);
      await testing.act(async () => {
        await timer.callback();
      });
    },
    async visibility(hidden) {
      await testing.act(async () => {
        Object.defineProperty(document, 'hidden', {
          configurable: true,
          value: hidden
        });
        document.dispatchEvent(new window.Event('visibilitychange'));
      });
    }
  };
}

test('makes no idle or moving requests and refreshes once after local controls stop', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  await h.visibility(true);
  await h.visibility(false);
  assert.equal(h.fetch.mock.callCount(), 0);
  assert.equal(h.timers.size, 0);
  await h.move(10);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  await h.move(20, 10);
  assert.equal(h.positionCalls().length, 0);
  assert.equal(h.timers.size, 0);
  await h.move(0);
  assert.equal(h.positionCalls().length, 1);
  assert.equal(h.refresh.mock.callCount(), 0);
  await h.nextPosition();
  assert.equal(h.positionCalls().length, 2);
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  assert.equal(h.timers.size, 0);
  await h.move(0);
  await h.move(0);
  assert.equal(
    h.positionCalls().length,
    2,
    'stop retries must not restart checks'
  );
  hook.unmount();
});

test('waits for both pan/tilt and zoom to stop and ignores stale stop replies', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  await h.move(10);
  await h.zoom(6000);
  await h.move(0);
  assert.equal(h.positionCalls().length, 0, 'zoom is still active');
  const oldStop = deferred();
  h.responses.command = async () => oldStop.promise;
  await h.zoom(0);
  h.responses.command = async () => new Response('');
  await h.zoom(-6000);
  await testing.act(async () => oldStop.resolve(new Response('')));
  assert.equal(
    h.positionCalls().length,
    0,
    'a newer zoom replaced the old stop'
  );
  await h.zoom(0);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  hook.unmount();
});

test('keeps outlines hidden until the final read and cancels it on a new movement', async (t) => {
  const h = setup(t);
  const finalRead = deferred();
  h.refresh.mock.mockImplementationOnce(() => finalRead.promise);
  const hook = await h.render();
  await h.move(10);
  await h.move(0);
  const [id, timer] = [...h.timers].find(([, timer]) => timer.delay === 100);
  h.timers.delete(id);
  let settling;
  await testing.act(async () => {
    settling = timer.callback();
  });
  const signal = h.refresh.mock.calls[0].arguments[0];
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  await h.move(10);
  assert.equal(signal.aborted, true);
  await testing.act(async () => {
    finalRead.resolve();
    await settling;
  });
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  assert.equal(h.timers.size, 0);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('bounds post-stop position checks and reports an unsettled camera without idle retries', async (t) => {
  let pan = 0;
  const h = setup(t, async () => positionResponse(pan++));
  t.mock.method(console, 'error', () => {});
  const hook = await h.render();
  await h.move(10);
  await h.move(0);
  for (let i = 0; i < 4; i++) await h.nextPosition();
  assert.equal(h.positionCalls().length, 5);
  assert.equal(h.refresh.mock.callCount(), 0);
  assert.equal(h.onError.mock.callCount(), 1);
  assert.match(h.onError.mock.calls[0].arguments[0], /did not settle/);
  assert.equal(h.timers.size, 0);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  hook.unmount();
});

test('reports a failed final read, keeps outlines hidden, and recovers after another move', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  h.refresh.mock.mockImplementationOnce(async () => {
    throw new Error('Mask read failed');
  });
  const hook = await h.render();
  await h.move(10);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.onError.mock.callCount(), 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  await h.move(10);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('cancels checks in hidden tabs and does not let late replies restart them', async (t) => {
  const pending = deferred();
  const h = setup(t, () => pending.promise);
  const hook = await h.render();
  await h.move(10);
  await h.move(0);
  const signal = h.positionCalls()[0].arguments[1].signal;
  await h.visibility(true);
  assert.equal(signal.aborted, true);
  assert.equal(h.timers.size, 0);
  h.responses.position = async () => positionResponse();
  await h.visibility(false);
  await testing.act(async () => pending.resolve(positionResponse(99)));
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.timers.size, 0);
  await h.visibility(true);
  await h.visibility(false);
  assert.equal(
    h.positionCalls().length,
    3,
    'showing an idle tab must not query position'
  );
  hook.unmount();
});

test('scopes notifications to the selected channel and unsubscribes on exit', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  const otherChannel = 'other-channel';
  await h.move(10, 0, otherChannel);
  await h.move(0, 0, otherChannel);
  assert.equal(h.positionCalls().length, 0);
  await h.move(10);
  await h.move(0);
  const signal = h.positionCalls()[0].arguments[1].signal;
  await testing.act(async () =>
    hook.rerender({ ...h.props, channel: otherChannel })
  );
  assert.equal(signal.aborted, true);
  assert.equal(h.timers.size, 0);
  await h.move(10);
  await h.move(0);
  assert.equal(h.positionCalls().length, 1);
  hook.unmount();
  await h.move(10, 0, otherChannel);
  await h.move(0, 0, otherChannel);
  assert.equal(h.positionCalls().length, 1);
});

test('makes no refresh requests when disabled and times out stalled post-stop requests', async (t) => {
  const h = setup(
    t,
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      })
  );
  t.mock.method(console, 'error', () => {});
  const hook = await h.render({ enabled: false });
  await h.move(10);
  await h.move(0);
  assert.equal(h.positionCalls().length, 0);
  await testing.act(async () => hook.rerender(h.props));
  await h.move(10);
  await h.move(0);
  const [id, timeout] = [...h.timers][0];
  h.timers.delete(id);
  await testing.act(async () => {
    timeout.callback();
  });
  assert.equal(h.onError.mock.callCount(), 1);
  assert.match(h.onError.mock.calls[0].arguments[0], /timed out/);
  assert.equal(h.timers.size, 0);
  hook.unmount();
});

test('does not refresh before a successful stop command reply', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const hook = await h.render();
  await h.move(10);
  h.responses.command = async () => new Response('Failed', { status: 500 });
  await h.move(0);
  assert.equal(h.positionCalls().length, 0);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  h.responses.command = async () => new Response('');
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  hook.unmount();
});

test('rejects generic PTZ support when the selected channel cannot move', async (t) => {
  const h = setup(t);
  const group = `root.PTZ.Support.S${h.props.channel}`;
  const parameters = {
    'root.Properties.PTZ.PTZ': 'yes',
    [`${group}.ContinuousPan`]: 'false',
    [`${group}.ContinuousTilt`]: 'false',
    [`${group}.ContinuousZoom`]: 'false',
    'root.PTZ.Support.S99.ContinuousPan': 'true'
  };
  const support = ptz.getPtzCapabilities(parameters, h.props.channel);
  assert.deepEqual(support, { pan: false, tilt: false, zoom: false });
  globalThis.__ptzControlTest = {
    parameters,
    channel: { currentChannel: h.props.channel }
  };
  const masks = await h.render({
    enabled: support.pan || support.tilt || support.zoom
  });
  const keyboard = renderKeyboard();
  for (const key of ['ArrowRight', 'ArrowUp', '+', '-']) {
    testing.fireEvent.keyDown(document.body, { key });
    testing.fireEvent.keyUp(document.body, { key });
  }
  await testing.act(async () => {
    keyboard.result.current.movePTZ(30, 30);
    keyboard.result.current.zoom(6000);
    keyboard.result.current.stopMovement();
    keyboard.result.current.stopZoom();
  });
  const crosshair = testing.render(
    React.createElement(PtzCrosshairControl, {
      currentChannel: h.props.channel,
      enabled: true,
      renderInFront: true,
      surfaceWidth: 960,
      surfaceHeight: 540
    })
  );
  assert.equal(crosshair.container.querySelector('[data-ptz-crosshair]'), null);
  crosshair.unmount();
  keyboard.unmount();
  assert.equal(
    h.fetch.mock.callCount(),
    0,
    'unsupported controls must send no commands, including cleanup stops'
  );
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  assert.equal(h.timers.size, 0);
  masks.unmount();
});

test('preserves supported keyboard axes and zoom while ignoring unsupported directions', async (t) => {
  const h = setup(t);
  const group = `root.PTZ.Support.S${h.props.channel}`;
  globalThis.__ptzControlTest = {
    parameters: {
      [`${group}.ContinuousPan`]: 'true',
      [`${group}.ContinuousZoom`]: 'true'
    },
    channel: { currentChannel: h.props.channel }
  };
  const keyboard = renderKeyboard();
  await testing.act(async () => {
    testing.fireEvent.keyDown(document.body, { key: 'ArrowUp' });
    testing.fireEvent.keyUp(document.body, { key: 'ArrowUp' });
    testing.fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    testing.fireEvent.keyDown(document.body, { key: '+' });
    testing.fireEvent.keyUp(document.body, { key: 'ArrowRight' });
    testing.fireEvent.keyUp(document.body, { key: '+' });
  });
  assert.deepEqual(
    h.fetch.mock.calls.map(
      ({ arguments: [url] }) => new URL(url, 'http://camera').search
    ),
    [
      `?camera=${h.props.channel}&continuouspantiltmove=30,0`,
      `?camera=${h.props.channel}&continuouszoommove=6000`,
      `?camera=${h.props.channel}&continuouspantiltmove=0,0`,
      `?camera=${h.props.channel}&continuouszoommove=0`
    ]
  );
  keyboard.unmount();
});

test('a rejected start restores outlines without querying an unsupported PTZ endpoint', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const hook = await h.render();
  h.responses.command = async () =>
    new Response('Error:\nCamera 1 does not map to any serial port');
  await h.move(10);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  assert.equal(h.onError.mock.callCount(), 1);
  assert.equal(h.positionCalls().length, 0);
  assert.equal(h.timers.size, 0);
  await h.move(0);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  assert.equal(h.positionCalls().length, 0);
  h.responses.command = async () => new Response('');
  await h.move(10);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  hook.unmount();
});

test('a late rejected start cannot cancel a newer successful movement', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const hook = await h.render();
  const oldStart = deferred();
  h.responses.command = async () => oldStart.promise;
  await h.move(10);
  h.responses.command = async () => new Response('');
  await h.move(20);
  await testing.act(async () =>
    oldStart.resolve(new Response('Error:\nCommand rejected'))
  );
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  assert.equal(h.onError.mock.callCount(), 0);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  hook.unmount();
});

test('canvas hides outlines, names and handles during PTZ without losing selection', () => {
  const noop = () => {};
  const state = {
    frame: { source: 0, width: 1920, height: 1080 },
    rotation: 0,
    appearance: { color: 'mosaic' },
    masks: [
      {
        id: 1,
        name: 'Door',
        enabled: true,
        points: [
          { x: 100, y: 100 },
          { x: 400, y: 100 },
          { x: 400, y: 400 }
        ]
      }
    ],
    selectedMaskId: 1,
    setSelectedMaskId: noop,
    setStreamSize: noop,
    updateMaskPoints: noop,
    capabilities: { maxCorners: 10 },
    ptzMoving: false
  };
  globalThis.__privacyCanvasTest = state;
  const canvas = () =>
    React.createElement(PrivacyMaskCanvas, {
      dimensions: {
        videoWidth: 1920,
        videoHeight: 1080,
        pixelWidth: 960,
        pixelHeight: 540
      }
    });
  const view = testing.render(canvas());
  assert.equal(view.container.querySelectorAll('polygon').length, 1);
  assert.equal(view.container.querySelector('text').textContent, 'Door');
  assert.ok(view.container.querySelectorAll('circle').length > 0);
  state.ptzMoving = true;
  view.rerender(canvas());
  assert.equal(view.container.querySelector('svg'), null);
  state.ptzMoving = false;
  view.rerender(canvas());
  assert.equal(view.container.querySelectorAll('polygon').length, 1);
  assert.ok(view.container.querySelectorAll('circle').length > 0);
  assert.equal(state.selectedMaskId, 1);
});

test('manual refresh retries a failed stopped view but not during movement', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  h.refresh.mock.mockImplementationOnce(async () => {
    throw new Error('Mask read failed');
  });
  const hook = await h.render({ retryRequest: 0 });
  await h.move(10);
  await testing.act(async () => {
    hook.rerender({ ...h.props, retryRequest: 1 });
  });
  assert.equal(h.positionCalls().length, 0);
  await h.move(0);
  await h.nextPosition();
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  await testing.act(async () => {
    hook.rerender({ ...h.props, retryRequest: 2 });
  });
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 2);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});
