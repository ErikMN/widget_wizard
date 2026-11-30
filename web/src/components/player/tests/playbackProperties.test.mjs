import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

let dom;
let server;
let testing;
let React;
let usePlaybackProperties;
let usePlaybackVolume;
let usePlaybackRetry;

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost'
  });

  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'MutationObserver',
    'Event',
    'MouseEvent',
    'navigator',
    'localStorage'
  ]) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === 'window' ? dom.window : dom.window[key]
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  testing = await import('@testing-library/react');
  React = await import('react');
  ({ usePlaybackProperties } = await server.ssrLoadModule(
    '/src/components/player/native/usePlaybackProperties.ts'
  ));
  ({ usePlaybackVolume } = await server.ssrLoadModule(
    '/src/components/player/native/usePlaybackVolume.ts'
  ));
  ({ usePlaybackRetry } = await server.ssrLoadModule(
    '/src/components/player/native/usePlaybackRetry.ts'
  ));
});

afterEach(() => {
  testing?.cleanup();
  window.localStorage.clear();
});

after(async () => {
  await server?.close();
  dom?.window.close();
  for (const key of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'MutationObserver',
    'Event',
    'MouseEvent',
    'navigator',
    'localStorage',
    'IS_REACT_ACT_ENVIRONMENT'
  ]) {
    delete globalThis[key];
  }
});

test('stream replacement invalidates old properties but preserves aspect ratio', () => {
  const first = {};
  const second = {};
  const { result, rerender } = testing.renderHook(
    (request) => usePlaybackProperties(request),
    { initialProps: first }
  );
  const video = { width: 1920, height: 1080, volume: 0.5, el: {} };

  testing.act(() => result.current.onPlaying(video));
  assert.equal(result.current.videoProperties, video);
  assert.equal(result.current.volume, 1);
  const reportOldStream = result.current.onPlaying;

  rerender(second);
  assert.equal(result.current.videoProperties, undefined);
  assert.equal(result.current.volume, undefined);
  assert.equal(result.current.naturalAspectRatio, 1920 / 1080);

  testing.act(() => reportOldStream(video));
  assert.equal(result.current.videoProperties, undefined);

  const image = { width: 1920, height: 1080, el: {} };
  testing.act(() => result.current.onPlaying(image));
  assert.equal(result.current.videoProperties, image);
  assert.equal(result.current.volume, undefined);

  testing.act(() => reportOldStream(video));
  assert.equal(result.current.videoProperties, image);
  assert.equal(result.current.volume, undefined);
});

test('stop invalidates properties and a restart reports the new geometry', () => {
  const { result, rerender } = testing.renderHook(
    (request) => usePlaybackProperties(request),
    { initialProps: {} }
  );
  testing.act(() =>
    result.current.onPlaying({ width: 1920, height: 1080, volume: 0.5 })
  );
  testing.act(() => result.current.setVolume(0.25));
  assert.equal(result.current.volume, 0.25);

  const reportStoppedStream = result.current.onPlaying;
  rerender(undefined);
  testing.act(() =>
    reportStoppedStream({ width: 640, height: 480, volume: 1 })
  );
  assert.equal(result.current.videoProperties, undefined);
  assert.equal(result.current.volume, undefined);
  assert.equal(result.current.naturalAspectRatio, 1920 / 1080);

  rerender({});
  const next = { width: 1080, height: 1920, volume: 0.75 };
  testing.act(() => result.current.onPlaying(next));
  assert.equal(result.current.videoProperties, next);
  assert.equal(result.current.volume, 0.25);
  assert.equal(result.current.naturalAspectRatio, 1080 / 1920);
});

test('only forwards termination callbacks from the active request', () => {
  let ended = 0;
  const onStreamEnded = () => {
    ended++;
  };
  const { result, rerender, unmount } = testing.renderHook(
    (request) => usePlaybackProperties(request, onStreamEnded),
    { initialProps: {} }
  );

  const firstEnded = result.current.onEnded;
  testing.act(() => firstEnded());
  assert.equal(ended, 1);

  rerender({});
  const secondEnded = result.current.onEnded;
  testing.act(() => firstEnded());
  assert.equal(ended, 1);
  testing.act(() => secondEnded());
  assert.equal(ended, 2);

  rerender(undefined);
  testing.act(() => secondEnded());
  testing.act(() => result.current.onEnded());
  assert.equal(ended, 2);

  rerender({});
  const restartedEnded = result.current.onEnded;
  testing.act(() => secondEnded());
  testing.act(() => restartedEnded());
  assert.equal(ended, 3);

  unmount();
  testing.act(() => restartedEnded());
  assert.equal(ended, 3);
});

test('clears playback properties on termination without retrying fatal errors', () => {
  let retries = 0;
  const { result, rerender } = testing.renderHook(
    (request) => usePlaybackProperties(request, () => retries++),
    { initialProps: {} }
  );
  const properties = { width: 1920, height: 1080, volume: 0.5 };

  assert.equal(result.current.waiting, true);
  assert.equal(result.current.ended, false);
  testing.act(() => result.current.onPlaying(properties));
  assert.equal(result.current.waiting, false);
  assert.equal(result.current.ended, false);

  const reportPlaying = result.current.onPlaying;
  const reportEnded = result.current.onEnded;
  testing.act(() => reportEnded(false));
  assert.equal(result.current.videoProperties, undefined);
  assert.equal(result.current.volume, undefined);
  assert.equal(result.current.waiting, false);
  assert.equal(result.current.ended, true);
  assert.equal(result.current.naturalAspectRatio, 1920 / 1080);
  assert.equal(retries, 0);

  testing.act(() => {
    reportPlaying(properties);
    reportEnded();
  });
  assert.equal(result.current.videoProperties, undefined);
  assert.equal(retries, 0);

  rerender({});
  assert.equal(result.current.waiting, true);
  assert.equal(result.current.ended, false);
  testing.act(() => result.current.onPlaying(properties));
  const endCurrent = result.current.onEnded;
  testing.act(() => {
    endCurrent(true);
    endCurrent(true);
  });
  assert.equal(result.current.videoProperties, undefined);
  assert.equal(result.current.waiting, false);
  assert.equal(result.current.ended, true);
  assert.equal(retries, 1);

  rerender(undefined);
  assert.equal(result.current.waiting, false);
  assert.equal(result.current.ended, false);
});

test('preserves the selected volume across playback reports and format changes', () => {
  const { result, rerender } = testing.renderHook(
    (request) => usePlaybackProperties(request),
    { initialProps: { format: 'RTP_H264' } }
  );
  const audio = { width: 1920, height: 1080, volume: 0 };
  testing.act(() => result.current.onPlaying(audio));
  assert.equal(result.current.volume, 1);
  assert.equal(localStorage.getItem('streamVolume'), null);

  testing.act(() => result.current.setVolume(0.6));
  assert.equal(result.current.volume, 0.6);
  assert.equal(JSON.parse(localStorage.getItem('streamVolume')), 0.6);

  testing.act(() => result.current.onPlaying({ ...audio, width: 1280 }));
  assert.equal(result.current.volume, 0.6);

  rerender({ format: 'MP4_H264' });
  testing.act(() => result.current.onPlaying({ width: 1280, height: 720 }));
  assert.equal(result.current.volume, undefined);
  assert.equal(JSON.parse(localStorage.getItem('streamVolume')), 0.6);

  rerender({ format: 'RTP_H264' });
  testing.act(() => result.current.onPlaying(audio));
  assert.equal(result.current.volume, 0.6);
  testing.act(() => result.current.onEnded(false));
  assert.equal(result.current.volume, undefined);
  rerender({ format: 'RTP_H264' });
  testing.act(() => result.current.onPlaying(audio));
  assert.equal(result.current.volume, 0.6);
});

test('restores the selected volume including mute when the player remounts', () => {
  for (const selected of [0.35, 0]) {
    const initialRequest = {};
    const first = testing.renderHook(() =>
      usePlaybackProperties(initialRequest)
    );
    testing.act(() =>
      first.result.current.onPlaying({ width: 640, height: 480, volume: 0 })
    );
    testing.act(() => first.result.current.setVolume(selected));
    first.unmount();
    const request = {};
    const next = testing.renderHook(() => usePlaybackProperties(request));
    assert.equal(next.result.current.volume, undefined);
    testing.act(() =>
      next.result.current.onPlaying({ width: 640, height: 480, volume: 0.75 })
    );
    assert.equal(next.result.current.volume, selected);
    next.unmount();
  }
});

test('ignores invalid stored or supplied volume values', () => {
  for (const invalid of [-1, 2, '0.5', null, {}]) {
    localStorage.setItem('streamVolume', JSON.stringify(invalid));
    const request = {};
    const { result, unmount } = testing.renderHook(() =>
      usePlaybackProperties(request)
    );
    testing.act(() =>
      result.current.onPlaying({ width: 640, height: 480, volume: 0 })
    );
    assert.equal(result.current.volume, 1);
    testing.act(() => result.current.setVolume(0.5));
    for (const value of [-1, 2, NaN, Infinity]) {
      testing.act(() => result.current.setVolume(value));
      assert.equal(result.current.volume, 0.5);
    }
    assert.equal(JSON.parse(localStorage.getItem('streamVolume')), 0.5);
    unmount();
  }
});

/* Model a browser that pauses when audible autoplay is refused. */
const audioVideo = (allowAudio = true) => ({
  volume: 1,
  muted: true,
  paused: false,
  allowAudio,
  attempts: [],
  play() {
    this.attempts.push({ volume: this.volume, muted: this.muted });
    if (!this.muted && !this.allowAudio) {
      this.paused = true;
      return Promise.reject(
        new DOMException('Autoplay blocked', 'NotAllowedError')
      );
    }
    this.paused = false;
    return Promise.resolve();
  }
});

test('restores full volume when audible autoplay is permitted', async () => {
  const video = audioVideo();
  const saved = [];
  const saveVolume = (value) => saved.push(value);
  const { result } = testing.renderHook(() =>
    usePlaybackVolume(video, 1, saveVolume)
  );
  await testing.act(async () => {});
  assert.equal(result.current.volume, 1);
  assert.equal(result.current.audioBlocked, false);
  assert.equal(video.volume, 1);
  assert.equal(video.muted, false);
  assert.equal(video.paused, false);
  assert.deepEqual(saved, []);
});

test('resumes muted on autoplay refusal without saving mute', async () => {
  const video = audioVideo(false);
  const saved = [];
  const saveVolume = (value) => saved.push(value);
  const { result, rerender } = testing.renderHook(
    (preferred) => usePlaybackVolume(video, preferred, saveVolume),
    { initialProps: 0.6 }
  );
  await testing.act(async () => {});
  assert.equal(result.current.volume, 0.6);
  assert.equal(result.current.audioBlocked, true);
  assert.equal(result.current.muted, true);
  assert.equal(video.muted, true);
  assert.equal(video.paused, false);
  assert.deepEqual(video.attempts, [
    { volume: 0.6, muted: false },
    { volume: 0.6, muted: true }
  ]);
  assert.deepEqual(saved, []);

  rerender(0.6);
  assert.equal(video.attempts.length, 2);

  video.allowAudio = true;
  await testing.act(async () => result.current.toggleMute());
  assert.equal(result.current.volume, 0.6);
  assert.equal(result.current.audioBlocked, false);
  assert.equal(result.current.muted, false);
  assert.equal(video.muted, false);
  assert.equal(video.paused, false);
  assert.deepEqual(saved, []);
  assert.equal(video.attempts.length, 3);
});

test('applies slider changes synchronously and does not repeat them in an effect', async () => {
  const video = audioVideo();
  const { result } = testing.renderHook(() => {
    const [preferredVolume, saveVolume] = React.useState(0.5);
    return usePlaybackVolume(video, preferredVolume, saveVolume);
  });
  await testing.act(async () => {});
  testing.act(() => {
    result.current.setVolume(0);
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0);
  });
  await testing.act(async () => {});
  assert.equal(video.attempts.length, 2);
  assert.equal(result.current.volume, 0);
});

test('ignores a rejected playback attempt after the element is replaced', async () => {
  const first = audioVideo();
  let reject;
  first.play = () =>
    new Promise((resolve, rejectPlay) => {
      reject = rejectPlay;
    });
  const second = audioVideo();
  const { result, rerender } = testing.renderHook(
    (video) => usePlaybackVolume(video, 1, () => {}),
    { initialProps: first }
  );
  rerender(second);
  await testing.act(async () => {
    reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
  });
  assert.equal(result.current.volume, 1);
  assert.equal(first.muted, false);
  assert.equal(second.muted, false);
  assert.equal(second.attempts.length, 1);
});

test('honors a saved mute without attempting audible autoplay', async () => {
  const video = audioVideo(false);
  const { result, rerender } = testing.renderHook(
    (element) => usePlaybackVolume(element, 0, () => {}),
    { initialProps: video }
  );
  await testing.act(async () => {});
  assert.equal(result.current.volume, 0);
  assert.equal(result.current.audioBlocked, false);
  assert.equal(result.current.muted, true);
  assert.deepEqual(video.attempts, [{ volume: 0, muted: true }]);
  rerender(undefined);
  assert.equal(result.current.volume, undefined);
});

test('ignores autoplay refusal from an obsolete slider value', async () => {
  const video = audioVideo();
  let reject;
  const originalPlay = video.play;
  video.play = () =>
    new Promise((resolve, rejectPlay) => {
      reject = rejectPlay;
    });
  const { result } = testing.renderHook(() => {
    const [preferredVolume, saveVolume] = React.useState(1);
    return usePlaybackVolume(video, preferredVolume, saveVolume);
  });
  video.play = originalPlay;
  await testing.act(async () => result.current.setVolume(0.4));
  await testing.act(async () => {
    reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
  });
  assert.equal(result.current.volume, 0.4);
  assert.equal(video.muted, false);
  assert.deepEqual(video.attempts, [{ volume: 0.4, muted: false }]);
});

test('ignores an autoplay refusal after stopping playback', async () => {
  const video = audioVideo();
  let reject;
  video.play = () =>
    new Promise((resolve, rejectPlay) => {
      reject = rejectPlay;
    });
  const { result, rerender } = testing.renderHook(
    (element) => usePlaybackVolume(element, element ? 1 : undefined, () => {}),
    { initialProps: video }
  );
  rerender(undefined);
  await testing.act(async () => {
    reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
  });
  assert.equal(result.current.volume, undefined);
  assert.equal(video.muted, false);
  assert.deepEqual(video.attempts, []);
});

test('restores the saved slider value after reload even when audible autoplay is blocked', async () => {
  const mountVolume = (video) => {
    const request = {};
    const mounted = testing.renderHook(() => {
      const properties = usePlaybackProperties(request);
      const playback = usePlaybackVolume(
        properties.videoProperties?.el,
        properties.volume,
        properties.setVolume
      );
      return { ...playback, onPlaying: properties.onPlaying };
    });
    testing.act(() =>
      mounted.result.current.onPlaying({
        el: video,
        width: 640,
        height: 480,
        volume: 0
      })
    );
    return mounted;
  };

  const first = mountVolume(audioVideo());
  await testing.act(async () => {});
  assert.equal(first.result.current.volume, 1);
  await testing.act(async () => first.result.current.setVolume(0.45));
  first.unmount();

  const video = audioVideo(false);
  const next = mountVolume(video);
  await testing.act(async () => {});
  assert.equal(next.result.current.volume, 0.45);
  assert.equal(next.result.current.audioBlocked, true);
  assert.equal(video.paused, false);
  assert.equal(video.muted, true);
  assert.equal(JSON.parse(localStorage.getItem('streamVolume')), 0.45);

  video.allowAudio = true;
  await testing.act(async () => next.result.current.toggleMute());
  assert.equal(next.result.current.volume, 0.45);
  assert.equal(next.result.current.audioBlocked, false);
  assert.equal(video.volume, 0.45);
  assert.equal(video.muted, false);
  assert.equal(JSON.parse(localStorage.getItem('streamVolume')), 0.45);
});

test('mute toggles preserve volume and the choice across stream replacements and reloads', async () => {
  const first = audioVideo();
  const saved = [];
  const saveVolume = (value) => saved.push(value);
  const { result, rerender, unmount } = testing.renderHook(
    (video) => usePlaybackVolume(video, 0.45, saveVolume),
    { initialProps: first }
  );
  await testing.act(async () => {});
  assert.equal(result.current.muted, false);

  await testing.act(async () => result.current.toggleMute());
  assert.equal(result.current.volume, 0.45);
  assert.equal(result.current.muted, true);
  assert.equal(first.muted, true);
  assert.equal(JSON.parse(localStorage.getItem('streamMuted')), true);

  const second = audioVideo();
  rerender(undefined);
  assert.equal(result.current.volume, undefined);
  rerender(second);
  await testing.act(async () => {});
  assert.equal(result.current.muted, true);
  assert.deepEqual(second.attempts, [{ volume: 0.45, muted: true }]);
  await testing.act(async () => result.current.toggleMute());
  assert.equal(result.current.muted, false);
  assert.equal(second.muted, false);
  assert.equal(JSON.parse(localStorage.getItem('streamMuted')), false);

  const third = audioVideo();
  rerender(third);
  await testing.act(async () => {});
  assert.equal(result.current.muted, false);
  assert.deepEqual(third.attempts, [{ volume: 0.45, muted: false }]);

  await testing.act(async () => result.current.toggleMute());
  unmount();
  const reloaded = audioVideo();
  const next = testing.renderHook(() =>
    usePlaybackVolume(reloaded, 0.45, saveVolume)
  );
  await testing.act(async () => {});
  assert.equal(next.result.current.muted, true);
  assert.deepEqual(reloaded.attempts, [{ volume: 0.45, muted: true }]);
  assert.deepEqual(saved, []);
});

test('browser refusal on a replacement does not change the saved mute choice', async () => {
  const first = audioVideo(false);
  const { result, rerender } = testing.renderHook(
    (video) => usePlaybackVolume(video, 0.45, () => {}),
    { initialProps: first }
  );
  await testing.act(async () => {});
  assert.equal(result.current.muted, true);
  assert.equal(result.current.audioBlocked, true);
  first.allowAudio = true;
  await testing.act(async () => result.current.toggleMute());
  assert.equal(result.current.muted, false);

  const second = audioVideo(false);
  rerender(second);
  await testing.act(async () => {});
  assert.equal(result.current.volume, 0.45);
  assert.equal(result.current.muted, true);
  assert.equal(result.current.audioBlocked, true);
  assert.equal(second.paused, false);
  assert.equal(JSON.parse(localStorage.getItem('streamMuted')), false);

  rerender(audioVideo());
  await testing.act(async () => {});
  assert.equal(result.current.muted, false);
  assert.equal(result.current.audioBlocked, false);
});

test('unmuting a zero slider restores the default and moving the slider unmutes', async () => {
  const video = audioVideo();
  localStorage.setItem('streamMuted', 'true');
  const { result } = testing.renderHook(() => {
    const [preferredVolume, saveVolume] = React.useState(0);
    return usePlaybackVolume(video, preferredVolume, saveVolume);
  });
  await testing.act(async () => {});
  assert.equal(result.current.muted, true);
  await testing.act(async () => result.current.toggleMute());
  assert.equal(result.current.volume, 1);
  assert.equal(result.current.muted, false);
  assert.equal(video.volume, 1);
  await testing.act(async () => result.current.toggleMute());
  await testing.act(async () => result.current.setVolume(0.25));
  assert.equal(result.current.muted, false);
  assert.equal(video.muted, false);
  assert.equal(video.volume, 0.25);
});

test('bounds retries and allows only one scheduled reconnect at a time', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let retried = 0;
  const onRetry = () => retried++;
  const { result } = testing.renderHook(() => usePlaybackRetry(true, onRetry));
  for (let i = 0; i < 3; i++) {
    result.current.schedule();
    result.current.schedule();
    t.mock.timers.tick(999);
    assert.equal(retried, i);
    t.mock.timers.tick(1);
    assert.equal(retried, i + 1);
  }
  result.current.schedule();
  t.mock.timers.tick(10000);
  assert.equal(retried, 3);
  result.current.reset();
  result.current.schedule();
  t.mock.timers.tick(1000);
  assert.equal(retried, 4);
});

test('cancels pending retries on stop, replacement or unmount', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let retried = 0;
  const onRetry = () => retried++;
  const { result, rerender, unmount } = testing.renderHook(
    (enabled) => usePlaybackRetry(enabled, onRetry),
    { initialProps: true }
  );
  result.current.schedule();
  result.current.cancel();
  t.mock.timers.tick(1000);
  assert.equal(retried, 0);
  result.current.reset();
  result.current.schedule();
  rerender(false);
  result.current.schedule();
  t.mock.timers.tick(1000);
  assert.equal(retried, 0);
  rerender(true);
  result.current.reset();
  result.current.schedule();
  unmount();
  t.mock.timers.tick(1000);
  assert.equal(retried, 0);
});
