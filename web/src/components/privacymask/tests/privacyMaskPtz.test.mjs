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
let OverlaySurface;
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
          if (
            importer?.endsWith('/OverlaySurface.tsx') &&
            source.startsWith('./')
          ) {
            return '\0ptz-test:surface';
          }
          if (
            importer?.endsWith('/usePtzMoveRefresh.ts') &&
            source === './ptzEvents'
          ) {
            return '\0ptz-test:events';
          }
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
          if (id === '\0ptz-test:surface') {
            return `
              import React from 'react';
              export const useChannelContext = () => ({ currentChannel: '1' });
              export const useAppSettingsContext = () => ({
                appSettings: { enablePtzCrosshair: true }
              });
              export const useWidgetData = () => ({ activeWidgets: [] });
              export const useWidgetUi = () => ({
                activeDraggableWidget: {}, setActiveDraggableWidget() {},
                setOpenWidgetId() {}
              });
              export const useOverlayContext = () => ({
                activeOverlays: [], activeDraggableOverlay: {},
                setActiveDraggableOverlay() {}, onSelectOverlay() {}
              });
              export const WidgetBox = () => null;
              export const OverlayBox = () => null;
              export default () => React.createElement('div', { 'data-testid': 'ptz-control' });
            `;
          }
          if (id === '\0ptz-test:events') {
            return 'export const subscribeCameraPtzEvents = (...args) => globalThis.__privacyPtzEvents.subscribe(...args);';
          }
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
  ({ default: OverlaySurface } = await server.ssrLoadModule(
    '/src/components/OverlaySurface.tsx'
  ));
});

afterEach(() => {
  testing.cleanup();
  delete globalThis.__privacyCanvasTest;
  delete globalThis.__ptzControlTest;
  delete globalThis.__privacyPtzEvents;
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
  const events = {
    initialState: false,
    onState: null,
    onError: null,
    subscribe(_channel, onState, onError) {
      events.onState = onState;
      events.onError = onError;
      queueMicrotask(() => events.onState?.(events.initialState));
      return () => {
        events.onState = null;
        events.onError = null;
      };
    }
  };
  globalThis.__privacyPtzEvents = events;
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
    events,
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
      if (overrides.enabled !== false) {
        refresh.mock.resetCalls();
        onMovingChange.mock.resetCalls();
      }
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

test('PTZ controls wait for stream dimensions and a visible video area', () => {
  const dimensions = {
    videoWidth: 0,
    videoHeight: 0,
    pixelWidth: 640,
    pixelHeight: 360,
    offsetX: 0,
    offsetY: 0
  };
  const renderSurface = (size) =>
    React.createElement(
      MemoryRouter,
      { initialEntries: ['/widgets'] },
      React.createElement(OverlaySurface, { dimensions: size })
    );
  const view = testing.render(renderSurface(dimensions));
  assert.equal(view.queryByTestId('ptz-control'), null);
  view.rerender(
    renderSurface({
      ...dimensions,
      videoWidth: 1920,
      videoHeight: 1080,
      pixelHeight: 0
    })
  );
  assert.equal(view.queryByTestId('ptz-control'), null);
  view.rerender(
    renderSurface({
      ...dimensions,
      videoWidth: 1920,
      videoHeight: 1080
    })
  );
  assert.ok(view.queryByTestId('ptz-control'));
});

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

for (const openingMoving of [false, true]) {
  test(
    openingMoving
      ? 'opening during camera movement keeps masks hidden until the camera stops'
      : 'camera movement from another client hides masks until the stopped view is refreshed',
    async (t) => {
      const h = setup(t);
      h.events.initialState = openingMoving;
      let hook;
      if (openingMoving) {
        await testing.act(async () => {
          hook = testing.renderHook((options) => usePtzMoveRefresh(options), {
            initialProps: h.props
          });
        });
        assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
      } else {
        hook = await h.render();
      }
      h.refresh.mock.resetCalls();
      h.onMovingChange.mock.resetCalls();
      if (!openingMoving) {
        await testing.act(async () => h.events.onState(true));
        assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
      }
      assert.equal(h.positionCalls().length, 0);
      await testing.act(async () => h.events.onState(false));
      assert.equal(h.positionCalls().length, 1);
      await h.nextPosition();
      assert.equal(h.refresh.mock.callCount(), 1);
      assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
      hook.unmount();
    }
  );
}

test('waits for camera movement and local controls to both stop', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  await testing.act(async () => h.events.onState(true));
  await h.move(10);
  await h.move(0);
  assert.equal(h.positionCalls().length, 0);
  await testing.act(async () => h.events.onState(false));
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

for (const movement of ['local', 'camera']) {
  test(`a new ${movement} movement cancels an in-flight stopped-view refresh`, async (t) => {
    const h = setup(t);
    const hook = await h.render();
    const read = deferred();
    h.refresh.mock.mockImplementationOnce(() => read.promise);
    const move = (active) =>
      movement === 'local'
        ? h.move(active ? 10 : 0)
        : testing.act(async () => h.events.onState(active));
    await move(true);
    await move(false);
    const [id, timer] = [...h.timers].find(([, timer]) => timer.delay === 100);
    h.timers.delete(id);
    let settling;
    await testing.act(async () => {
      settling = timer.callback();
    });
    const signal = h.refresh.mock.calls[0].arguments[0];
    await move(true);
    assert.equal(signal.aborted, true);
    await testing.act(async () => {
      read.resolve();
      await settling;
    });
    assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
    await move(false);
    await h.nextPosition();
    assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
    hook.unmount();
  });
}

test('retries a stopped-view read superseded by a mask write', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  h.refresh.mock.mockImplementationOnce(async () => {
    throw new DOMException('Privacy mask list was superseded', 'AbortError');
  });
  await testing.act(async () => h.events.onState(true));
  await testing.act(async () => h.events.onState(false));
  await h.nextPosition();
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onError.mock.callCount(), 0);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  const [id, retry] = [...h.timers].find(([, timer]) => timer.delay === 100);
  assert.ok(retry, 'a brief retry should wait for the other list read');
  h.timers.delete(id);
  await testing.act(async () => retry.callback());
  for (
    let attempt = 0;
    attempt < 5 && h.refresh.mock.callCount() < 2;
    attempt++
  ) {
    const [timerId, timer] = [...h.timers].find(
      ([, candidate]) => candidate.delay === 100
    );
    assert.ok(timer, 'a settling check should be pending');
    h.timers.delete(timerId);
    await testing.act(async () => {
      await timer.callback();
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
  assert.equal(h.refresh.mock.callCount(), 2);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('keeps masks hidden after event disconnection until reconnected and refreshed', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  await testing.act(async () => h.events.onError(new Error('Events lost')));
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  assert.equal(h.onError.mock.calls.at(-1).arguments[0], 'Events lost');
  assert.equal(h.positionCalls().length, 0);
  await testing.act(async () => h.events.onState(false));
  assert.equal(h.positionCalls().length, 1);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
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
  const hook = await h.render();
  h.refresh.mock.mockImplementationOnce(async () => {
    throw new Error('Mask read failed');
  });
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

for (const command of [0, 10]) {
  test(`a rejected PTZ ${command === 0 ? 'stop' : 'start'} does not leave outlines hidden during a refresh`, async (t) => {
    const h = setup(t);
    t.mock.method(console, 'error', () => {});
    const hook = await h.render();
    await testing.act(async () => h.events.onState(true));
    await testing.act(async () => h.events.onState(false));
    const signal = h.positionCalls()[0].arguments[1].signal;
    h.responses.command = async () => new Response('Error:\nCommand rejected');

    await h.move(command);

    assert.equal(signal.aborted, command !== 0);
    assert.equal(h.onError.mock.callCount(), 1);
    assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
    await h.nextPosition();
    assert.equal(h.refresh.mock.callCount(), 1);
    assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
    hook.unmount();
  });
}

test('a timed-out stop is reconciled when camera events report that movement stopped', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const hook = await h.render();
  await h.move(10);
  await new Promise((resolve) => setImmediate(resolve));
  h.responses.command = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        'abort',
        () => reject(options.signal.reason),
        { once: true }
      );
    });
  await h.move(0);
  timeout.abort(new Error('PTZ command timed out'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);
  await testing.act(async () => h.events.onState(true));
  await testing.act(async () => h.events.onState(false));
  assert.equal(h.positionCalls().length, 1);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('a stopped event clears a pending start when that command fails', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const hook = await h.render();
  await h.move(10);
  await new Promise((resolve) => setImmediate(resolve));
  await testing.act(async () => h.events.onState(true));

  const start = deferred();
  h.responses.command = () => start.promise;
  await h.move(20);
  await testing.act(async () => h.events.onState(false));
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);

  await testing.act(async () => {
    start.resolve(new Response('Error:\nCommand rejected'));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(h.positionCalls().length, 1);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('a stopped event before a successful start reply clears local movement', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  const start = deferred();
  h.responses.command = () => start.promise;
  await h.move(10);
  await testing.act(async () => h.events.onState(true));
  await testing.act(async () => h.events.onState(false));
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], true);

  await testing.act(async () => {
    start.resolve(new Response(''));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(h.positionCalls().length, 1);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  hook.unmount();
});

test('an initial idle snapshot does not stop a pending PTZ start', async (t) => {
  const h = setup(t);
  const start = deferred();
  h.responses.command = () => start.promise;
  await h.move(10);
  const hook = await h.render();

  await testing.act(async () => {
    start.resolve(new Response(''));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(h.positionCalls().length, 0);
  const movement = [];
  const unsubscribe = ptz.subscribePtzMovement(h.props.channel, (active) =>
    movement.push(active)
  );
  assert.deepEqual(movement, [true]);
  unsubscribe();
  hook.unmount();
});

test('a reconnect snapshot cannot stop a PTZ start sent while disconnected', async (t) => {
  const h = setup(t);
  const hook = await h.render();
  await testing.act(async () => h.events.onState(true));
  await testing.act(async () => h.events.onError(new Error('Events lost')));
  const start = deferred();
  h.responses.command = () => start.promise;
  await h.move(10);
  await testing.act(async () => h.events.onState(false));
  await testing.act(async () => {
    start.resolve(new Response(''));
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(h.positionCalls().length, 0);
  const movement = [];
  const unsubscribe = ptz.subscribePtzMovement(h.props.channel, (active) =>
    movement.push(active)
  );
  assert.deepEqual(movement, [true]);

  await testing.act(async () => h.events.onState(true));
  await testing.act(async () => h.events.onState(false));
  assert.equal(h.positionCalls().length, 1);
  await h.nextPosition();
  assert.equal(h.refresh.mock.callCount(), 1);
  assert.equal(h.onMovingChange.mock.calls.at(-1).arguments[0], false);
  unsubscribe();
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
    rotationReady: true,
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

test('switching channels cancels a drag instead of editing the new channel mask', (t) => {
  class PointerEvent extends window.MouseEvent {
    constructor(type, options = {}) {
      super(type, options);
      this.pointerId = options.pointerId ?? 1;
    }
  }
  const previousPointerEvent = window.PointerEvent;
  window.PointerEvent = PointerEvent;
  t.after(() => {
    window.PointerEvent = previousPointerEvent;
  });
  const updateMaskPoints = t.mock.fn();
  const noop = () => {};
  const state = {
    frame: { source: 0, width: 1920, height: 1080 },
    rotation: 0,
    rotationReady: true,
    appearance: { color: 'black' },
    masks: [
      {
        id: 1,
        name: 'Channel 1',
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
    updateMaskPoints,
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
  const svg = view.container.querySelector('svg');
  svg.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 960,
    height: 540
  });
  svg.setPointerCapture = noop;
  svg.hasPointerCapture = () => true;
  svg.releasePointerCapture = noop;
  const startDrag = () => {
    testing.fireEvent.pointerDown(view.container.querySelector('polygon'), {
      pointerId: 1,
      button: 0,
      clientX: 100,
      clientY: 100
    });
    testing.fireEvent.pointerMove(svg, {
      pointerId: 1,
      clientX: 120,
      clientY: 100
    });
  };

  startDrag();
  state.frame = { ...state.frame, source: 1 };
  state.masks = [
    {
      ...state.masks[0],
      name: 'Channel 2',
      points: [
        { x: 700, y: 700 },
        { x: 800, y: 700 },
        { x: 800, y: 800 }
      ]
    }
  ];
  view.rerender(canvas());
  testing.fireEvent.pointerUp(svg, { pointerId: 1 });
  assert.equal(updateMaskPoints.mock.callCount(), 0);

  startDrag();
  testing.fireEvent.pointerUp(svg, { pointerId: 1 });
  assert.equal(updateMaskPoints.mock.callCount(), 1);
  assert.deepEqual(updateMaskPoints.mock.calls[0].arguments, [
    1,
    [
      { x: 740, y: 700 },
      { x: 840, y: 700 },
      { x: 840, y: 800 }
    ]
  ]);
});

test('manual refresh retries a failed stopped view but not during movement', async (t) => {
  const h = setup(t);
  t.mock.method(console, 'error', () => {});
  const hook = await h.render({ retryRequest: 0 });
  h.refresh.mock.mockImplementationOnce(async () => {
    throw new Error('Mask read failed');
  });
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
