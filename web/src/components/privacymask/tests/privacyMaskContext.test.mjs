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

test('blocks duplication until PTZ mask positions have refreshed', async (t) => {
  const add = t.mock.fn(async () => {});
  const hook = mount({ apiAddPrivacyMask: add });
  await testing.act(async () => {
    await hook.result.current.refresh();
    hook.result.current.setPtzMoving(true);
  });
  await testing.act(async () => {
    assert.equal(
      await hook.result.current.duplicateMask(hook.result.current.masks[0]),
      false
    );
  });
  assert.equal(add.mock.callCount(), 0);
  await testing.act(async () => {
    hook.result.current.setPtzMoving(false);
  });
  await testing.act(async () => {
    assert.equal(
      await hook.result.current.duplicateMask(hook.result.current.masks[0]),
      true
    );
  });
  assert.equal(add.mock.callCount(), 1);
});

test('rejects a queued duplicate if PTZ changes the view before it is sent', async (t) => {
  const pending = deferred();
  const add = t.mock.fn(() => pending.promise);
  const hook = mount({ apiAddPrivacyMask: add });
  await testing.act(async () => hook.result.current.refresh());
  let first;
  let copy;
  await testing.act(async () => {
    first = hook.result.current.addMask();
    copy = hook.result.current.duplicateMask(hook.result.current.masks[0]);
  });
  assert.equal(add.mock.callCount(), 1);

  await testing.act(async () => {
    hook.result.current.setPtzMoving(true);
    hook.result.current.setPtzMoving(false);
    pending.resolve();
    assert.equal(await first, true);
    assert.equal(await copy, false);
  });
  assert.equal(add.mock.callCount(), 1);
});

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

test('does not send a queued shape edit after PTZ changes the view', async () => {
  const rename = deferred();
  const updates = [];
  const original = mask('Source 1');
  const hook = mount({
    apiListPrivacyMasks: async () => [structuredClone(original)],
    apiRenamePrivacyMask: async (_source, _id, name) => {
      await rename.promise;
      original.name = name;
    },
    apiUpdatePrivacyMask: async (_frame, name, points) => {
      updates.push([name, points]);
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let renaming;
  let updating;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'Renamed');
    updating = hook.result.current.updateMaskPoints(1, [
      { x: 200, y: 200 },
      { x: 400, y: 200 },
      { x: 400, y: 400 }
    ]);
  });
  await testing.act(async () => {
    hook.result.current.setPtzMoving(true);
    hook.result.current.setPtzMoving(false);
    rename.resolve();
    assert.equal(await renaming, true);
    assert.equal(await updating, false);
  });
  assert.deepEqual(updates, []);
});

test('rejects default mask adds queued across PTZ movement', async () => {
  const firstAdd = deferred();
  const adds = [];
  const hook = mount({
    apiAddPrivacyMask: async (_frame, name) => {
      adds.push(name);
      if (adds.length === 1) await firstAdd.promise;
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let first;
  let queued;
  await testing.act(async () => {
    first = hook.result.current.addMask();
    queued = hook.result.current.addMask();
  });
  assert.equal(adds.length, 1);
  await testing.act(async () => {
    hook.result.current.setPtzMoving(true);
    hook.result.current.setPtzMoving(false);
    firstAdd.resolve();
    assert.equal(await first, true);
    assert.equal(await queued, false);
  });
  assert.equal(adds.length, 1);
});

test('rejects a queued add when rotation refresh starts before it is sent', async () => {
  const firstAdd = deferred();
  const rotation = deferred();
  const writes = [];
  const hook = mount({
    apiAddPrivacyMask: async (_frame, name) => {
      writes.push(name);
      if (writes.length === 1) await firstAdd.promise;
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let first;
  let queued;
  await testing.act(async () => {
    first = hook.result.current.addMask();
    queued = hook.result.current.addMask();
  });
  globalThis.__privacyMaskTest.api.apiGetSourceRotation = () =>
    rotation.promise;
  let refreshing;
  await testing.act(async () => {
    refreshing = hook.result.current.refresh();
  });
  assert.equal(hook.result.current.rotationReady, false);

  await testing.act(async () => {
    firstAdd.resolve();
    assert.equal(await first, true);
    assert.equal(await queued, false);
  });
  assert.equal(writes.length, 1);
  await testing.act(async () => {
    rotation.resolve({ sourceRotation: true, rotation: '90' });
    await refreshing;
  });
});

test('queued removal uses the confirmed name after a superseded rename read', async () => {
  const renameRead = deferred();
  const refreshRead = deferred();
  const removed = [];
  let listReads = 0;
  const hook = mount({
    apiListPrivacyMasks: async () => {
      listReads++;
      if (listReads === 1) return [mask('Old')];
      if (listReads === 2) return renameRead.promise;
      if (listReads === 3) return refreshRead.promise;
      return [mask('New')];
    },
    apiRenamePrivacyMask: async () => {},
    apiRemovePrivacyMask: async (_source, name) => {
      removed.push(name);
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let renaming;
  let removing;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'New');
    removing = hook.result.current.removeMask(1);
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(listReads, 2);

  let refreshing;
  await testing.act(async () => {
    refreshing = hook.result.current.refresh();
  });
  assert.equal(listReads, 3);
  await testing.act(async () => {
    renameRead.resolve([mask('New')]);
    assert.equal(await renaming, true);
    assert.equal(await removing, true);
  });
  assert.deepEqual(removed, ['New']);
  await testing.act(async () => {
    refreshRead.resolve([mask('New')]);
    await refreshing;
  });
});

test('a fresh mask list after rename wins over the local rename result', async () => {
  const rename = deferred();
  let stored = [mask('Old', 1), mask('Other', 2)];
  const removed = [];
  const hook = mount({
    apiListPrivacyMasks: async () => structuredClone(stored),
    apiRenamePrivacyMask: async () => {
      await rename.promise;
    },
    apiRemovePrivacyMask: async (_source, name) => {
      removed.push(stored.find((entry) => entry.name === name)?.id);
      stored = stored.filter((entry) => entry.name !== name);
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let renaming;
  let removing;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'Local');
    removing = hook.result.current.removeMask(1);
    await new Promise((resolve) => setImmediate(resolve));
  });

  await testing.act(async () => {
    stored = [mask('Remote', 1), mask('Local', 2)];
    rename.resolve();
    await Promise.all([renaming, removing]);
  });
  assert.deepEqual(removed, [1]);
});

test('does not remove a replacement mask when the queued target disappeared', async () => {
  const rename = deferred();
  let stored = [mask('Original', 1)];
  const removed = [];
  const hook = mount({
    apiListPrivacyMasks: async () => structuredClone(stored),
    apiRenamePrivacyMask: async () => rename.promise,
    apiRemovePrivacyMask: async (_source, name) => {
      removed.push(stored.find((entry) => entry.name === name)?.id);
      stored = stored.filter((entry) => entry.name !== name);
    }
  });
  await testing.act(async () => hook.result.current.refresh());
  let renaming;
  let removing;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'Renamed');
    removing = hook.result.current.removeMask(1);
    await new Promise((resolve) => setImmediate(resolve));
  });

  await testing.act(async () => {
    stored = [mask('Original', 2)];
    rename.resolve();
    assert.equal(await renaming, true);
    assert.equal(await removing, false);
  });
  assert.deepEqual(removed, []);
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
  assert.equal(hook.result.current.rotationReady, false);
  assert.equal(hook.result.current.rotation, 0);
  assert.equal(hook.result.current.appearance.color, 'black');
  assert.equal(hook.result.current.appearance.mosaicScale, 5);
  globalThis.__privacyMaskTest.api.apiGetSourceRotation = async () => ({
    sourceRotation: true,
    rotation: '90'
  });
  await testing.act(async () => hook.result.current.refresh());
  assert.equal(hook.result.current.rotation, 90);
  assert.equal(hook.result.current.rotationReady, true);
});

test('keeps pending writes ordered when returning to the same channel', async () => {
  const disable = deferred();
  const stored = mask();
  const calls = [];
  const hook = mount({
    apiListPrivacyMasks: async (frame) => [
      frame.source === 0 ? structuredClone(stored) : mask('Source 2')
    ],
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
  await testing.act(async () => {
    disabling = hook.result.current.setMaskEnabled(1, false);
  });
  for (const channel of ['2', '1']) {
    await testing.act(async () => {
      globalThis.__privacyMaskTest.channel.currentChannel = channel;
      hook.rerender();
    });
    await testing.act(async () => {
      await hook.result.current.refresh();
    });
  }
  let enabling;
  await testing.act(async () => {
    enabling = hook.result.current.setMaskEnabled(1, true);
  });
  assert.deepEqual(calls, [false]);
  await testing.act(async () => {
    disable.resolve();
    assert.equal(await disabling, true);
    assert.equal(await enabling, true);
  });
  assert.deepEqual(calls, [false, true]);
  assert.equal(stored.enabled, true);
  assert.equal(hook.result.current.masks[0].enabled, true);
});

test('remove all waits for a pending rename and removes the current names', async () => {
  const rename = deferred();
  let stored = [mask(), mask('Window', 2)];
  const removed = [];
  const hook = mount({
    apiListPrivacyMasks: async () => structuredClone(stored),
    apiRenamePrivacyMask: async (_source, id, name) => {
      await rename.promise;
      stored.find((item) => item.id === id).name = name;
    },
    apiRemovePrivacyMask: async (source, name) => {
      assert.equal(source, 0);
      assert.ok(stored.some((item) => item.name === name));
      removed.push(name);
      stored = stored.filter((item) => item.name !== name);
    }
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  let renaming;
  let removing;
  await testing.act(async () => {
    renaming = hook.result.current.renameMask(1, 'Renamed door');
    removing = hook.result.current.removeAllMasks();
  });
  assert.deepEqual(removed, []);
  await testing.act(async () => {
    rename.resolve();
    assert.equal(await renaming, true);
    await removing;
  });
  assert.deepEqual(removed, ['Renamed door', 'Window']);
  assert.deepEqual(hook.result.current.masks, []);
});

test('rejects a PTZ list read superseded by a newer list request', async () => {
  const pending = deferred();
  let reads = 0;
  const hook = mount({
    apiListPrivacyMasks: async () =>
      reads++ === 0 ? pending.promise : [mask('Current')]
  });
  const signal = new AbortController().signal;
  let rejected;
  await testing.act(async () => {
    rejected = assert.rejects(
      hook.result.current.listMasks(signal),
      /superseded/
    );
    await hook.result.current.listMasks();
  });
  await testing.act(async () => {
    pending.resolve([mask('Stale')]);
    await rejected;
  });
  assert.equal(hook.result.current.masks[0].name, 'Current');
});

test('does not publish an old list when revisiting a channel', async () => {
  const pending = deferred();
  const hook = mount({ apiListPrivacyMasks: () => pending.promise });
  let reading;
  await testing.act(async () => {
    reading = hook.result.current.listMasks();
  });
  for (const channel of ['2', '1']) {
    await testing.act(async () => {
      globalThis.__privacyMaskTest.channel.currentChannel = channel;
      hook.rerender();
    });
  }
  await testing.act(async () => {
    pending.resolve([mask('Previous visit')]);
    await reading;
  });
  assert.deepEqual(hook.result.current.masks, []);
});

test('privacy mask writes do not change the global loading indicator', async () => {
  const pending = deferred();
  const hook = mount({ apiSetPrivacyMaskEnabled: () => pending.promise });
  const globalLoading = [];
  globalThis.__privacyMaskTest.status.setAppLoading = (value) => {
    globalLoading.push(value);
  };
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  let saving;
  await testing.act(async () => {
    saving = hook.result.current.setMaskEnabled(1, false);
  });
  assert.equal(hook.result.current.saving, true);
  await testing.act(async () => {
    pending.resolve();
    await saving;
  });
  assert.equal(hook.result.current.saving, false);
  assert.deepEqual(globalLoading, []);
});

test('remove all reserves every mask queue before later edits', async () => {
  const pending = deferred();
  let stored = [mask(), mask('Window', 2)];
  const calls = [];
  const hook = mount({
    apiListPrivacyMasks: async () => structuredClone(stored),
    apiRemovePrivacyMask: async (source, name) => {
      assert.equal(source, 0);
      calls.push(name);
      if (name === 'Door') await pending.promise;
      stored = stored.filter((item) => item.name !== name);
    },
    apiSetPrivacyMaskEnabled: async () => {
      calls.push('enable');
    }
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  let removing;
  let enabling;
  await testing.act(async () => {
    removing = hook.result.current.removeAllMasks();
  });
  await testing.act(async () => {
    enabling = hook.result.current.setMaskEnabled(2, true);
  });
  assert.deepEqual(calls, ['Door']);
  await testing.act(async () => {
    pending.resolve();
    await Promise.all([removing, enabling]);
  });
  assert.deepEqual(calls, ['Door', 'Window', 'enable']);
});

test('a privacy mask rendering failure leaves other components mounted', async (t) => {
  const { default: PrivacyMaskErrorBoundary } = await server.ssrLoadModule(
    '/src/components/privacymask/PrivacyMaskErrorBoundary.tsx'
  );
  t.mock.method(console, 'error', () => {});
  function BrokenEditor() {
    throw new Error('Editor failed');
  }
  const view = testing.render(
    React.createElement(
      React.Fragment,
      null,
      React.createElement('div', null, 'Other application content'),
      React.createElement(
        PrivacyMaskErrorBoundary,
        { fallback: 'Privacy mask editor failed' },
        React.createElement(BrokenEditor)
      )
    ),
    { onCaughtError() {} }
  );
  assert.ok(view.getByText('Other application content'));
  assert.ok(view.getByText('Privacy mask editor failed'));
});

test('removes individual and bulk masks from the selected source', async () => {
  let stored = [mask(), mask('Window', 2)];
  const calls = [];
  const hook = mount({
    apiListPrivacyMasks: async (frame) =>
      frame.source === 1 ? structuredClone(stored) : [mask()],
    apiRemovePrivacyMask: async (source, name) => {
      calls.push([source, name]);
      stored = stored.filter((item) => item.name !== name);
    }
  });
  await testing.act(async () => {
    globalThis.__privacyMaskTest.channel.currentChannel = '2';
    hook.rerender();
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  await testing.act(async () => {
    assert.equal(await hook.result.current.removeMask(1), true);
  });
  await testing.act(async () => {
    await hook.result.current.removeAllMasks();
  });
  assert.deepEqual(calls, [
    [1, 'Door'],
    [1, 'Window']
  ]);
  assert.deepEqual(hook.result.current.masks, []);
});

test('editing a visible corner preserves off-screen PTZ coordinates', async () => {
  const stored = mask();
  stored.points = [
    { x: -120, y: 100 },
    { x: 300, y: 100 },
    { x: 2100, y: 1200 }
  ];
  const updated = [stored.points[0], { x: 400, y: 200 }, stored.points[2]];
  const hook = mount({
    apiListPrivacyMasks: async () => [structuredClone(stored)],
    apiUpdatePrivacyMask: async (_frame, name, points) => {
      assert.equal(name, stored.name);
      stored.points = structuredClone(points);
    }
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  await testing.act(async () => {
    assert.equal(await hook.result.current.updateMaskPoints(1, updated), true);
  });
  assert.deepEqual(stored.points, updated);
  assert.deepEqual(hook.result.current.masks[0].points, updated);
});

test('hides unconfirmed mask state after a failed write and read until refreshed', async (t) => {
  t.mock.method(console, 'error', () => {});
  const stored = mask();
  stored.enabled = false;
  let failRead = false;
  const writes = t.mock.fn(async () => {
    failRead = true;
    throw new Error('Enable failed');
  });
  const hook = mount({
    apiListPrivacyMasks: async () => {
      if (failRead) throw new Error('List failed');
      return [structuredClone(stored)];
    },
    apiSetPrivacyMaskEnabled: writes
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  await testing.act(async () => {
    assert.equal(await hook.result.current.setMaskEnabled(1, true), false);
  });
  assert.equal(hook.result.current.masksUnavailable, true);
  assert.deepEqual(hook.result.current.masks, []);
  await testing.act(async () => {
    assert.equal(await hook.result.current.setMaskEnabled(1, true), false);
    assert.equal(await hook.result.current.addMask(), false);
  });
  assert.equal(writes.mock.callCount(), 1);
  failRead = false;
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  assert.equal(hook.result.current.masksUnavailable, false);
  assert.equal(hook.result.current.masks[0].enabled, false);
});

test('serializes appearance changes across channel visits', async () => {
  const first = deferred();
  const calls = [];
  const hook = mount({
    apiSetPrivacyMaskAppearance: async (source, values) => {
      calls.push([source, values.color]);
      if (values.color === 'white') await first.promise;
    }
  });
  await testing.act(async () => {
    await hook.result.current.refresh();
  });
  let white;
  let black;
  await testing.act(async () => {
    white = hook.result.current.setAppearance({ color: 'white' });
  });
  for (const channel of ['2', '1']) {
    await testing.act(async () => {
      globalThis.__privacyMaskTest.channel.currentChannel = channel;
      hook.rerender();
    });
  }
  await testing.act(async () => {
    black = hook.result.current.setAppearance({ color: 'black' });
  });
  assert.deepEqual(calls, [[0, 'white']]);
  await testing.act(async () => {
    first.resolve();
    assert.equal(await white, true);
    assert.equal(await black, true);
  });
  assert.deepEqual(calls, [
    [0, 'white'],
    [0, 'black']
  ]);
  assert.equal(hook.result.current.appearance.color, 'black');
});

test('a stale appearance read cannot overwrite a completed change', async () => {
  const stale = deferred();
  const hook = mount({
    apiGetPrivacyMaskAppearance: () => stale.promise,
    apiSetPrivacyMaskAppearance: async () => {}
  });
  let refreshing;
  await testing.act(async () => {
    refreshing = hook.result.current.refresh();
  });
  await testing.act(async () => {
    assert.equal(
      await hook.result.current.setAppearance({ color: 'white' }),
      true
    );
  });
  await testing.act(async () => {
    stale.resolve({ color: 'black', mosaicScale: 5 });
    await refreshing;
  });
  assert.equal(hook.result.current.appearance.color, 'white');
});
