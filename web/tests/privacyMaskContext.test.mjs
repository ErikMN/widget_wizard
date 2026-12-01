import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

let server;
let dom;
let React;
let testing;
let PrivacyMaskProvider;
let usePrivacyMaskContext;

const apiNames = [
  'apiAddPrivacyMask',
  'apiGetMosaicScaleRange',
  'apiGetPrivacyMaskAppearance',
  'apiGetSourceRotation',
  'apiListPrivacyMasks',
  'apiRemovePrivacyMask',
  'apiRenamePrivacyMask',
  'apiSetPrivacyMaskAppearance',
  'apiSetPrivacyMaskEnabled',
  'apiUpdatePrivacyMask'
];

const modules = {
  api: apiNames
    .map(
      (name) =>
        `export const ${name} = (...args) => globalThis.__privacyMaskTest.api.${name}(...args);`
    )
    .join('\n'),
  app: `
export const useAlertActionsContext = () => globalThis.__privacyMaskTest.alert;
export const useAppStatusContext = () => globalThis.__privacyMaskTest.status;
export const useChannelContext = () => globalThis.__privacyMaskTest.channel;
`,
  parameters:
    'export const useParameters = () => globalThis.__privacyMaskTest.parameters;',
  utils: 'export const playSound = () => {};',
  logger: 'export const log = () => {};',
  audio: 'export default "/test.oga";'
};

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost'
  });
  for (const key of ['window', 'document', 'navigator']) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key]
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = await import('react');
  testing = await import('@testing-library/react');
  server = await createServer({
    configFile: false,
    plugins: [
      {
        name: 'privacy-mask-provider-test-dependencies',
        enforce: 'pre',
        resolveId(source, importer) {
          if (!importer?.endsWith('/PrivacyMaskContext.tsx')) return null;
          const id = source.endsWith('.oga')
            ? 'audio'
            : {
                './privacyMaskApi': 'api',
                '../context/AppContext': 'app',
                '../context/ParametersContext': 'parameters',
                '../../helpers/utils': 'utils',
                '../../helpers/logger': 'logger'
              }[source];
          return id ? '\0privacy-mask-test:' + id : null;
        },
        load(id) {
          const prefix = '\0privacy-mask-test:';
          return id.startsWith(prefix)
            ? modules[id.slice(prefix.length)]
            : null;
        }
      }
    ],
    server: { middlewareMode: true }
  });
  ({ PrivacyMaskProvider, usePrivacyMaskContext } = await server.ssrLoadModule(
    '/src/components/privacymask/PrivacyMaskContext.tsx'
  ));
});

afterEach(() => {
  testing.cleanup();
  delete globalThis.__privacyMaskTest;
});

after(async () => {
  await server?.close();
  dom?.window.close();
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mask(name = 'Door', id = 1) {
  return {
    id,
    name,
    enabled: true,
    zoomLowLimit: 0,
    points: [
      { x: 100, y: 100 },
      { x: 300, y: 100 },
      { x: 300, y: 300 }
    ]
  };
}

function mount(api) {
  globalThis.__privacyMaskTest = {
    alert: { handleOpenAlert() {} },
    status: { setAppLoading() {} },
    channel: { currentChannel: '1' },
    parameters: {
      parameters: {
        'root.Properties.PrivacyMask.PrivacyMask': 'yes',
        'root.Properties.PrivacyMask.Polygon': 'yes',
        'root.Properties.Image.Resolution': '1920x1080',
        'root.Image.I0.Overlay.MaskWindows.Color': 'black',
        'root.Image.I1.Overlay.MaskWindows.Color': 'black'
      }
    },
    api: {
      apiListPrivacyMasks: async () => [mask()],
      apiGetSourceRotation: async () => ({
        sourceRotation: true,
        rotation: '0'
      }),
      apiGetPrivacyMaskAppearance: async () => ({
        color: 'black',
        mosaicScale: 5
      }),
      apiGetMosaicScaleRange: async () => ({ min: 5, max: 8 }),
      ...api
    }
  };
  return testing.renderHook(() => usePrivacyMaskContext(), {
    wrapper: ({ children }) =>
      React.createElement(PrivacyMaskProvider, null, children)
  });
}

for (const name of ['Door', 'N'.repeat(64)]) {
  test(`duplicates ${name.length}-character names with unique, untruncated suffixes`, async () => {
    const original = mask(name);
    const masks = [original];
    const names = [];
    const hook = mount({
      apiListPrivacyMasks: async () => structuredClone(masks),
      apiAddPrivacyMask: async (_frame, copyName) => {
        names.push(copyName);
        masks.push(mask(copyName, masks.length + 1));
      }
    });
    await testing.act(async () => {
      await hook.result.current.refresh();
    });
    for (let i = 1; i <= 12; i++) {
      await testing.act(async () => {
        assert.equal(await hook.result.current.duplicateMask(original), true);
      });
      const suffix = i === 1 ? ' copy' : ` copy ${i}`;
      assert.equal(names.at(-1), name.slice(0, 64 - suffix.length) + suffix);
    }
    assert.equal(new Set([name, ...names]).size, 13);
  });
}

for (const fails of [false, true]) {
  test(`serializes enable changes after a ${fails ? 'failed' : 'successful'} disable`, async (t) => {
    const disable = deferred();
    const calls = [];
    const stored = mask();
    const error = t.mock.method(console, 'error', () => {});
    const hook = mount({
      apiListPrivacyMasks: async () => [structuredClone(stored)],
      apiSetPrivacyMaskEnabled: async (_source, _id, enabled) => {
        calls.push(enabled);
        if (!enabled) await disable.promise;
        stored.enabled = enabled;
      }
    });
    await testing.act(async () => {
      await hook.result.current.refresh();
    });
    let disabling;
    let enabling;
    await testing.act(async () => {
      disabling = hook.result.current.setMaskEnabled(1, false);
    });
    await testing.act(async () => {
      enabling = hook.result.current.setMaskEnabled(1, true);
    });
    assert.deepEqual(calls, [false]);
    await testing.act(async () => {
      if (fails) disable.reject(new Error('Disable failed'));
      else disable.resolve();
      assert.equal(await disabling, !fails);
      assert.equal(await enabling, true);
    });
    assert.deepEqual(calls, [false, true]);
    assert.equal(stored.enabled, true);
    assert.equal(hook.result.current.masks[0].enabled, true);
    assert.equal(error.mock.callCount(), fails ? 1 : 0);
  });
}

for (const finishOldFirst of [false, true]) {
  test(`keeps channel reads isolated when the old save finishes ${finishOldFirst ? 'before' : 'after'} the new list`, async () => {
    const update = deferred();
    const newList = deferred();
    const calls = [];
    const hook = mount({
      apiListPrivacyMasks: async (frame) => {
        calls.push(frame.source);
        return frame.source === 0 ? [mask('Source 1')] : newList.promise;
      },
      apiUpdatePrivacyMask: () => update.promise
    });
    await testing.act(async () => {
      await hook.result.current.refresh();
    });
    let saving;
    await testing.act(async () => {
      saving = hook.result.current.updateMaskPoints(1, mask().points);
    });
    await testing.act(async () => {
      globalThis.__privacyMaskTest.channel.currentChannel = '2';
      hook.rerender();
    });
    let refreshing;
    await testing.act(async () => {
      refreshing = hook.result.current.refresh();
    });
    const finishSave = () =>
      testing.act(async () => {
        update.resolve();
        await saving;
      });
    if (finishOldFirst) await finishSave();
    await testing.act(async () => {
      newList.resolve([mask('Source 2')]);
      await refreshing;
    });
    if (!finishOldFirst) await finishSave();
    assert.equal(hook.result.current.frame.source, 1);
    assert.equal(hook.result.current.masks[0]?.name, 'Source 2');
    assert.deepEqual(calls, [0, 1, 0]);
  });
}

test('makes no mask-related reads on view areas without their own mask settings', async (t) => {
  const reads = {
    apiListPrivacyMasks: t.mock.fn(async () => [mask()]),
    apiGetSourceRotation: t.mock.fn(async () => ({
      sourceRotation: true,
      rotation: '0'
    })),
    apiGetPrivacyMaskAppearance: t.mock.fn(async () => ({
      color: 'black',
      mosaicScale: 5
    })),
    apiGetMosaicScaleRange: t.mock.fn(async () => ({ min: 5, max: 8 }))
  };
  const hook = mount(reads);
  const parameters = {
    ...globalThis.__privacyMaskTest.parameters.parameters,
    'root.ImageSource.NbrOfSources': '1',
    'root.Image.I0.Source': '0',
    'root.Image.I1.Source': '0',
    'root.Image.I2.Source': '0',
    'root.Properties.Image.I2.Resolution': '3840x2160'
  };
  delete parameters['root.Image.I1.Overlay.MaskWindows.Color'];
  globalThis.__privacyMaskTest.parameters.parameters = parameters;
  await testing.act(async () => {
    hook.rerender();
    hook.result.current.setStreamSize({ width: 640, height: 360 });
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  assert.equal(hook.result.current.capabilities.supported, true);
  assert.equal(hook.result.current.masks.length, 1);
  const counts = Object.values(reads).map((read) => read.mock.callCount());

  for (const channel of ['2', '3']) {
    await testing.act(async () => {
      globalThis.__privacyMaskTest.channel.currentChannel = channel;
      hook.rerender();
    });
    await testing.act(async () => {
      await hook.result.current.refresh();
      await hook.result.current.listMasks();
    });
    assert.deepEqual(
      Object.values(reads).map((read) => read.mock.callCount()),
      counts
    );
    assert.equal(hook.result.current.capabilities.supported, false);
    assert.equal(hook.result.current.frame, null);
    assert.deepEqual(hook.result.current.masks, []);
  }

  await testing.act(async () => {
    globalThis.__privacyMaskTest.channel.currentChannel = '1';
    hook.rerender();
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  assert.equal(hook.result.current.capabilities.supported, true);
  assert.equal(hook.result.current.masks.length, 1);
  assert.deepEqual(
    reads.apiListPrivacyMasks.mock.calls.map(
      (call) => call.arguments[0].source
    ),
    [0, 0]
  );
});

test('queued edits keep the original channel name after a pending rename', async () => {
  const rename = deferred();
  const original = mask('Source 1');
  const updates = [];
  const hook = mount({
    apiListPrivacyMasks: async (frame) => [
      frame.source === 0 ? structuredClone(original) : mask('Source 2')
    ],
    apiRenamePrivacyMask: async (_source, _id, name) => {
      await rename.promise;
      original.name = name;
    },
    apiUpdatePrivacyMask: async (frame, name) => {
      updates.push([frame.source, name]);
    }
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  let renaming;
  let updating;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'Renamed source 1');
    updating = hook.result.current.updateMaskPoints(1, original.points);
  });
  await testing.act(async () => {
    globalThis.__privacyMaskTest.channel.currentChannel = '2';
    hook.rerender();
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  await testing.act(async () => {
    rename.resolve();
    assert.equal(await renaming, true);
    assert.equal(await updating, true);
  });
  assert.deepEqual(updates, [[0, 'Renamed source 1']]);
  assert.equal(hook.result.current.masks[0]?.name, 'Source 2');
});

test('discards old channel masks, rotation and appearance before a replacement refresh', async () => {
  const masks = deferred();
  const rotation = deferred();
  const appearance = deferred();
  const hook = mount({
    apiListPrivacyMasks: () => masks.promise,
    apiGetSourceRotation: () => rotation.promise,
    apiGetPrivacyMaskAppearance: () => appearance.promise
  });
  let refreshing;
  await testing.act(async () => {
    refreshing = hook.result.current.refresh();
  });
  await testing.act(async () => {
    globalThis.__privacyMaskTest.channel.currentChannel = '2';
    hook.rerender();
  });
  await testing.act(async () => {
    masks.resolve([mask('Old source')]);
    rotation.resolve({ sourceRotation: true, rotation: '90' });
    appearance.resolve({ color: 'white', mosaicScale: 8 });
    await refreshing;
  });
  assert.deepEqual(hook.result.current.masks, []);
  assert.equal(hook.result.current.rotation, 0);
  assert.equal(hook.result.current.appearance.color, 'black');
  assert.equal(hook.result.current.appearance.mosaicScale, 5);
});
