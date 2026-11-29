import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';

let dom;
let server;
let React;
let testing;
let PlaybackArea;
let PlayerControls;
let nativeServer;
let NativePlaybackArea;
let nativeAudioServer;
let NativeAudioPlaybackArea;

const legacyModule = `
import React from 'react';

export const Format = {
  RTP_H264: 'RTP_H264',
  RTP_JPEG: 'RTP_JPEG'
};

export const PlaybackArea = (props) => {
  globalThis.__legacyPlaybackProps = props;
  const tag = props.format === Format.RTP_JPEG ? 'canvas' : 'video';
  return React.createElement(tag, { ref: props.forwardedRef });
};
`;

const mp4Module = `
export const startHttpMp4Stream = (video, src, onEnded) => {
  const stream = { video, src, onEnded, stopped: false };
  globalThis.__mp4Playback = stream;
  return () => { stream.stopped = true; };
};
`;

const jpegModule = `
export const startJpegStream = (canvas, urls, offset, onPlaying, onEnded, autoRetry) => {
  const stream = { canvas, urls, offset, onPlaying, onEnded, autoRetry, stopped: false };
  globalThis.__jpegPlayback = stream;
  return () => { stream.stopped = true; };
};
`;

const h264Module = `
export const startH264VideoStream = (video, urls, offset, onEnded, options) => {
  const stream = { video, urls, offset, onEnded, options, stopped: false };
  globalThis.__h264Playback = stream;
  return () => { stream.stopped = true; };
};
`;

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://camera'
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
    'navigator'
  ]) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === 'window' ? dom.window : dom.window[key]
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const createTestServer = (native, audio) => createServer({
    configFile: false,
    define: {
      'import.meta.env.VITE_NATIVE_RTP_H264': native === undefined ? 'undefined' : JSON.stringify(native ? '1' : '0'),
      'import.meta.env.VITE_NATIVE_RTP_H264_AUDIO': audio === undefined ? 'undefined' : JSON.stringify(audio ? '1' : '0')
    },
    server: { middlewareMode: true, ws: false, hmr: false },
    /* Keep mocked packages inside Vite so the test resolver can intercept them. */
    ssr: { noExternal: ['media-stream-player', '@mui/icons-material', '@mui/material'] },
    plugins: [
      {
        name: 'playback-area-test',
        enforce: 'pre',
        resolveId(id) {
          if (id === './PlayerSettings') {
            return '\0playback-area-test:settings';
          }
          if (id === '../CustomComponents') {
            return '\0playback-area-test:controls';
          }
          if (id === '../../theme') {
            return '\0playback-area-test:theme';
          }
          if (id.startsWith('@mui/icons-material/')) {
            return '\0playback-area-test:icon';
          }
          if (id === '@mui/material/Tooltip') {
            return '\0playback-area-test:tooltip';
          }
          if (id === 'media-stream-player') {
            return '\0playback-area-test:legacy';
          }
          if (id === './httpMp4Stream') {
            return '\0playback-area-test:mp4';
          }
          if (id === './rtsp/jpeg/jpegStream') {
            return '\0playback-area-test:jpeg';
          }
          if (id === './rtsp/h264/h264VideoStream') {
            return '\0playback-area-test:h264';
          }
        },
        load(id) {
          /* Keep unrelated settings and styled buttons out of the progress tests. */
          if (id === '\0playback-area-test:settings') {
            return 'export const PlayerSettings = () => null;';
          }
          if (id === '\0playback-area-test:controls') {
            return `import React from 'react';
              export const CustomStyledIconButton = ({ children, onClick, disabled, 'aria-label': label }) =>
                React.createElement('button', { onClick, disabled, 'aria-label': label }, children);
              export const CustomSlider = ({ min, max, step, value }) =>
                React.createElement('input', { type: 'range', min, max, step, value, readOnly: true });`;
          }
          if (id === '\0playback-area-test:theme') {
            return "export const darkTheme = { palette: { text: { primary: 'white' } } };";
          }
          if (id === '\0playback-area-test:icon') {
            return 'export default () => null;';
          }
          if (id === '\0playback-area-test:tooltip') {
            return 'export default ({ children }) => children;';
          }
          if (id === '\0playback-area-test:legacy') {
            return legacyModule;
          }
          if (id === '\0playback-area-test:mp4') {
            return mp4Module;
          }
          if (id === '\0playback-area-test:jpeg') {
            return jpegModule;
          }
          if (id === '\0playback-area-test:h264') {
            return h264Module;
          }
        }
      }
    ]
  });
  server = await createTestServer(false);
  nativeServer = await createTestServer(true, false);
  nativeAudioServer = await createTestServer();
  React = await import('react');
  testing = await import('@testing-library/react');
  ({ PlaybackArea } = await server.ssrLoadModule(
    '/src/components/player/native/PlaybackArea.tsx'
  ));
  ({ PlayerControls } = await server.ssrLoadModule(
    '/src/components/player/PlayerControls.tsx'
  ));
  ({ PlaybackArea: NativePlaybackArea } = await nativeServer.ssrLoadModule(
    '/src/components/player/native/PlaybackArea.tsx'
  ));
  ({ PlaybackArea: NativeAudioPlaybackArea } = await nativeAudioServer.ssrLoadModule(
    '/src/components/player/native/PlaybackArea.tsx'
  ));
});

afterEach(() => {
  testing?.cleanup();
  delete globalThis.__legacyPlaybackProps;
  delete globalThis.__mp4Playback;
  delete globalThis.__jpegPlayback;
  delete globalThis.__h264Playback;
});

after(async () => {
  await nativeAudioServer?.close();
  await nativeServer?.close();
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
    'IS_REACT_ACT_ENVIRONMENT'
  ]) {
    delete globalThis[key];
  }
});

function mount(format, Component = PlaybackArea) {
  const ref = React.createRef();
  const reports = [];
  const onPlaying = (properties) => reports.push(properties);
  const onEnded = () => {};
  const props = {
    ref,
    request: {
      play: true,
      host: 'camera',
      format,
      parameters: { camera: '2' },
      refresh: 0,
      offset: 5
    },
    autoRetry: true,
    onPlaying,
    onEnded
  };
  const view = testing.render(React.createElement(Component, props));

  return {
    ref,
    props,
    view,
    reports,
    rerender(changes) {
      view.rerender(React.createElement(Component, { ...props, ...changes }));
    }
  };
}

test('selects native JPEG and MJPEG playback and forwards the media ref', () => {
  const current = mount('JPEG');
  const first = current.ref.current;
  assert.equal(first.tagName, 'IMG');
  assert.equal(new URL(first.src).pathname, '/axis-cgi/jpg/image.cgi');
  assert.equal(new URL(first.src).protocol, 'https:');
  assert.equal(new URL(first.src).searchParams.get('camera'), '2');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);

  current.rerender({
    request: { ...current.props.request, format: 'MJPEG', secure: false }
  });

  const next = current.ref.current;
  assert.notEqual(next, first);
  assert.equal(next.tagName, 'IMG');
  assert.equal(first.hasAttribute('src'), false);
  assert.equal(new URL(next.src).pathname, '/mjpg/video.mjpg');
  assert.equal(new URL(next.src).protocol, 'http:');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);
});

test('replaces refreshed images and releases the source when stopped', () => {
  const current = mount('MJPEG');
  const first = current.ref.current;
  const request = { ...current.props.request, refresh: 1 };
  current.rerender({ request });

  const refreshed = current.ref.current;
  assert.notEqual(refreshed, first);
  assert.equal(first.hasAttribute('src'), false);
  assert.equal(new URL(refreshed.src).searchParams.get('timestamp'), '1');

  current.rerender({ request: { ...request, play: false } });
  assert.equal(refreshed.hasAttribute('src'), false);
  assert.equal(current.ref.current.hasAttribute('src'), false);

  current.rerender({ request });
  assert.ok(current.ref.current.hasAttribute('src'));
  const restarted = current.ref.current;
  current.view.unmount();
  assert.equal(restarted.hasAttribute('src'), false);
  assert.equal(current.ref.current, null);
});

test('forwards RTSP H.264 playback options to the legacy area', () => {
  const current = mount('RTP_H264');
  const request = { ...current.props.request, secure: true };
  current.rerender({ request });

  const legacy = globalThis.__legacyPlaybackProps;
  assert.equal(current.ref.current.tagName, 'VIDEO');
  assert.equal(legacy.forwardedRef, current.ref);
  assert.equal(legacy.format, 'RTP_H264');
  assert.equal(legacy.host, request.host);
  assert.equal(legacy.parameters, request.parameters);
  assert.equal(legacy.refresh, request.refresh);
  assert.equal(legacy.secure, true);
  assert.equal(legacy.play, true);
  assert.equal(legacy.offset, 5);
  assert.equal(legacy.autoRetry, true);
  assert.equal(typeof legacy.onPlaying, 'function');
  assert.equal(legacy.onEnded, current.props.onEnded);

  const previous = current.ref.current;
  current.rerender({ request: { ...request, refresh: 1 } });
  assert.notEqual(current.ref.current, previous);
});

test('selects native RTP JPEG and owns one session per playback request', () => {
  const current = mount('RTP_JPEG');
  const first = globalThis.__jpegPlayback;
  assert.equal(first.canvas, current.ref.current);
  assert.equal(first.canvas.tagName, 'CANVAS');
  assert.equal(first.offset, 5);
  assert.equal(first.urls.websocketUrl, 'wss://camera/rtsp-over-websocket');
  assert.equal(first.urls.tokenUrl, 'https://camera/axis-cgi/rtspwssession.cgi');
  const url = new URL(first.urls.url);
  assert.equal(url.pathname, '/axis-media/media.amp');
  assert.equal(url.searchParams.get('videocodec'), 'jpeg');
  assert.equal(url.searchParams.get('camera'), '2');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);

  current.rerender({ request: { ...current.props.request } });
  assert.equal(globalThis.__jpegPlayback, first);
  assert.equal(first.stopped, false);
  first.onPlaying({ el: first.canvas, width: 640, height: 480 });
  assert.deepEqual(current.reports, [{ el: first.canvas, width: 640, height: 480 }]);

  const request = { ...current.props.request, refresh: 1, offset: 10, secure: false };
  current.rerender({ request });
  const next = globalThis.__jpegPlayback;
  assert.equal(first.stopped, true);
  assert.notEqual(next.canvas, first.canvas);
  assert.equal(next.canvas, current.ref.current);
  assert.equal(next.offset, 10);
  assert.equal(next.urls.websocketUrl, 'ws://camera/rtsp-over-websocket');
  assert.equal(new URL(next.urls.url).searchParams.get('timestamp'), '1');

  current.rerender({ request: { ...request, play: false } });
  assert.equal(next.stopped, true);
  assert.equal(globalThis.__jpegPlayback, next);

  current.rerender({ request });
  const restarted = globalThis.__jpegPlayback;
  assert.notEqual(restarted, next);
  current.view.unmount();
  assert.equal(restarted.stopped, true);
  assert.equal(current.ref.current, null);
});

test('keeps the media reference current when switching between implementations', () => {
  const current = mount('RTP_H264');
  assert.equal(current.ref.current.tagName, 'VIDEO');

  current.rerender({
    request: { ...current.props.request, format: 'JPEG' }
  });
  const image = current.ref.current;
  assert.equal(image.tagName, 'IMG');

  current.rerender({
    request: { ...current.props.request, format: 'RTP_JPEG' }
  });
  assert.equal(image.hasAttribute('src'), false);
  assert.equal(current.ref.current.tagName, 'CANVAS');
  const jpeg = globalThis.__jpegPlayback;
  assert.equal(jpeg.canvas, current.ref.current);

  current.rerender({ request: current.props.request });
  assert.equal(jpeg.stopped, true);
  assert.equal(current.ref.current.tagName, 'VIDEO');
  assert.equal(globalThis.__legacyPlaybackProps.format, 'RTP_H264');
});

test('selects native HTTP MP4 playback and cleans up replaced requests', () => {
  const current = mount('MP4_H264');
  const first = globalThis.__mp4Playback;
  assert.equal(current.ref.current, first.video);
  assert.equal(first.video.tagName, 'VIDEO');
  assert.equal(first.onEnded, current.props.onEnded);
  const url = new URL(first.src);
  assert.equal(url.pathname, '/axis-cgi/media.cgi');
  assert.equal(url.searchParams.get('videocodec'), 'h264');
  assert.equal(url.searchParams.get('container'), 'mp4');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);

  current.rerender({
    request: { ...current.props.request, refresh: 1 }
  });
  const next = globalThis.__mp4Playback;
  assert.equal(first.stopped, true);
  assert.notEqual(first.video, next.video);
  assert.equal(current.ref.current, next.video);

  current.rerender({
    request: { ...current.props.request, format: 'RTP_H264' }
  });
  assert.equal(next.stopped, true);
  assert.equal(current.ref.current.tagName, 'VIDEO');
  assert.equal(globalThis.__legacyPlaybackProps.format, 'RTP_H264');
});

test('replaces the legacy RTSP component when seeking', () => {
  const current = mount('RTP_H264');
  const previous = current.ref.current;
  current.rerender({
    request: { ...current.props.request, offset: 10 }
  });
  assert.notEqual(current.ref.current, previous);
  assert.equal(globalThis.__legacyPlaybackProps.offset, 10);
});

test('reports a native image failure without requesting a retry', () => {
  const current = mount('MJPEG');
  const reports = [];
  current.rerender({ onEnded: (retry) => reports.push(retry) });
  const image = current.ref.current;

  testing.act(() => image.dispatchEvent(new window.Event('error')));
  testing.act(() => image.dispatchEvent(new window.Event('error')));
  assert.equal(image.hasAttribute('src'), false);
  assert.deepEqual(reports, [false]);
});

test('switches between H.264 and AV1 using the native HTTP MP4 component', () => {
  const current = mount('MP4_H264');
  const first = globalThis.__mp4Playback;
  current.rerender({
    request: { ...current.props.request, format: 'MP4_AV1' }
  });

  const av1 = globalThis.__mp4Playback;
  assert.equal(first.stopped, true);
  assert.equal(current.ref.current, av1.video);
  assert.equal(new URL(av1.src).searchParams.get('videocodec'), 'av1');
  assert.equal(new URL(av1.src).searchParams.get('container'), 'mp4');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);

  current.rerender({ request: current.props.request });
  assert.equal(av1.stopped, true);
  assert.equal(
    new URL(globalThis.__mp4Playback.src).searchParams.get('videocodec'),
    'h264'
  );
});

test('adapts legacy playback reports before forwarding them', () => {
  const current = mount('RTP_H264');
  const video = current.ref.current;
  const pipeline = { currentTime: 2 };
  const legacy = globalThis.__legacyPlaybackProps;
  legacy.onPlaying({
    el: video,
    width: 1920,
    height: 1080,
    volume: 0,
    pipeline,
    range: [8, 19],
    formatSupportsAudio: true
  });

  const [report] = current.reports;
  assert.equal(report.el, video);
  assert.equal(report.width, 1920);
  assert.equal(report.height, 1080);
  assert.equal(report.volume, 0);
  assert.equal(report.timeline.start, 8);
  assert.equal(report.timeline.end, 19);
  assert.equal(report.timeline.readCurrentTime(), 2);
  assert.equal('pipeline' in report, false);
  assert.equal('formatSupportsAudio' in report, false);
});

test('native images report dimensions and MP4 reports an additional live timeline', () => {
  for (const [format, width, height, event] of [
    ['JPEG', 'naturalWidth', 'naturalHeight', 'load'],
    ['MJPEG', 'naturalWidth', 'naturalHeight', 'load'],
    ['MP4_H264', 'videoWidth', 'videoHeight', 'playing'],
    ['MP4_AV1', 'videoWidth', 'videoHeight', 'playing']
  ]) {
    const current = mount(format);
    const media = current.ref.current;
    Object.defineProperties(media, {
      [width]: { value: 1280 },
      [height]: { value: 720 }
    });

    testing.act(() => media.dispatchEvent(new window.Event(event)));
    assert.equal(current.reports.length, 1);
    const { timeline, ...properties } = current.reports[0];
    assert.deepEqual(properties, { el: media, width: 1280, height: 720 });
    if (format === 'MP4_H264' || format === 'MP4_AV1') {
      assert.equal(timeline.start, undefined);
      assert.equal(timeline.end, undefined);
      assert.equal(timeline.readCurrentTime(), 0);
      media.currentTime = 2;
      assert.equal(timeline.readCurrentTime(), 2);
    } else {
      assert.equal(timeline, undefined);
    }
    current.view.unmount();
  }
});

test('supports explicit native video-only testing and cleans up replaced playback requests', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  const first = globalThis.__h264Playback;
  assert.equal(first.video, current.ref.current);
  assert.equal(first.video.tagName, 'VIDEO');
  assert.equal(first.offset, 5);
  assert.equal(new URL(first.urls.url).searchParams.get('videocodec'), 'h264');
  assert.equal(first.options.audio, false);
  assert.equal(new URL(first.urls.url).searchParams.get('audio'), '0');
  assert.equal(globalThis.__legacyPlaybackProps, undefined);
  Object.defineProperties(first.video, {
    videoWidth: { value: 1280 },
    videoHeight: { value: 720 }
  });
  testing.act(() => first.video.dispatchEvent(new window.Event('playing')));
  assert.deepEqual(current.reports, [{ el: first.video, width: 1280, height: 720, readMetrics: current.reports[0].readMetrics,
    timeline: current.reports[0].timeline }]);

  current.rerender({ request: { ...current.props.request } });
  assert.equal(globalThis.__h264Playback, first);
  assert.equal(first.stopped, false);
  current.rerender({ request: { ...current.props.request, refresh: 1 } });
  const next = globalThis.__h264Playback;
  assert.equal(first.stopped, true);
  assert.notEqual(next.video, first.video);
  assert.equal(next.video, current.ref.current);
  current.rerender({ request: { ...current.props.request, play: false } });
  assert.equal(next.stopped, true);
  current.view.unmount();
  assert.equal(current.ref.current, null);
});

test('uses native H.264 with optional AAC when neither testing flag is set', () => {
  const current = mount('RTP_H264', NativeAudioPlaybackArea);
  const stream = globalThis.__h264Playback;
  assert.equal(stream.options.audio, true);
  const url = new URL(stream.urls.url);
  assert.equal(url.searchParams.get('audio'), '1');
  assert.equal(url.searchParams.get('camera'), '2');
  assert.equal(current.props.request.parameters.audio, undefined);
  assert.equal(stream.video.muted, true);
  assert.equal(globalThis.__legacyPlaybackProps, undefined);
  stream.options.onAudioSelected(true);
  Object.defineProperties(stream.video, {
    videoWidth: { value: 1280, configurable: true },
    videoHeight: { value: 720, configurable: true }
  });
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  assert.deepEqual(current.reports, [{ el: stream.video, width: 1280, height: 720, volume: 0, readMetrics: current.reports[0].readMetrics,
    timeline: current.reports[0].timeline }]);

  stream.video.muted = false;
  stream.video.volume = 0.35;
  Object.defineProperty(stream.video, 'videoWidth', { value: 1920 });
  testing.act(() => stream.video.dispatchEvent(new window.Event('resize')));
  assert.deepEqual(current.reports.at(-1),
    { el: stream.video, width: 1920, height: 720, volume: 0.35, readMetrics: current.reports[0].readMetrics,
      timeline: current.reports[0].timeline });
  assert.equal(globalThis.__h264Playback, stream);

  current.rerender({ request: { ...current.props.request, refresh: 1 } });
  const next = globalThis.__h264Playback;
  assert.equal(stream.stopped, true);
  assert.equal(next.video.muted, true);
  current.view.unmount();
  assert.equal(next.stopped, true);
});

test('honors explicit audio parameters on native H.264 requests', () => {
  const current = mount('RTP_H264', NativeAudioPlaybackArea);
  const first = globalThis.__h264Playback;
  current.rerender({ request: {
    ...current.props.request, parameters: { camera: '2', audio: '0' }
  } });
  const silent = globalThis.__h264Playback;
  assert.equal(first.stopped, true);
  assert.equal(silent.options.audio, false);
  assert.equal(new URL(silent.urls.url).searchParams.get('audio'), '0');
  Object.defineProperties(silent.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => silent.video.dispatchEvent(new window.Event('playing')));
  assert.deepEqual(current.reports, [{ el: silent.video, width: 640, height: 480, readMetrics: current.reports[0].readMetrics,
    timeline: current.reports[0].timeline }]);
  current.view.unmount();

  const explicit = mount('RTP_H264', NativePlaybackArea);
  explicit.rerender({ request: {
    ...explicit.props.request, parameters: { camera: '2', audio: '1' }
  } });
  const enabled = globalThis.__h264Playback;
  assert.equal(enabled.options.audio, true);
  assert.equal(new URL(enabled.urls.url).searchParams.get('audio'), '1');
});

test('does not apply native audio testing defaults to other playback formats', () => {
  const current = mount('MP4_H264', NativeAudioPlaybackArea);
  assert.equal(new URL(globalThis.__mp4Playback.src).searchParams.has('audio'), false);
  current.rerender({ request: { ...current.props.request, format: 'RTP_JPEG' } });
  assert.equal(new URL(globalThis.__jpegPlayback.urls.url).searchParams.has('audio'), false);
});

test('keeps explicit audio parameters unchanged in the upstream comparison route', () => {
  const current = mount('RTP_H264');
  const request = { ...current.props.request, parameters: { audio: '1', camera: '2' } };
  current.rerender({ request });
  assert.equal(globalThis.__legacyPlaybackProps.parameters, request.parameters);
  assert.equal(globalThis.__h264Playback, undefined);
});

test('does not report playback or volume after native H.264 termination', () => {
  const current = mount('RTP_H264', NativeAudioPlaybackArea);
  const endings = [];
  current.rerender({ onEnded: (retry) => endings.push(retry) });
  const stream = globalThis.__h264Playback;
  Object.defineProperties(stream.video, {
    videoWidth: { value: 1280, configurable: true },
    videoHeight: { value: 720 }
  });
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  assert.equal(current.reports.length, 1);
  testing.act(() => stream.onEnded(false));
  Object.defineProperty(stream.video, 'videoWidth', { value: 1920 });
  testing.act(() => stream.video.dispatchEvent(new window.Event('resize')));
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  testing.act(() => stream.onEnded(true));
  assert.equal(current.reports.length, 1);
  assert.deepEqual(endings, [false]);
  current.view.unmount();
  assert.equal(stream.stopped, true);
});

test('ignores late native H.264 callbacks after replacing a request', () => {
  const current = mount('RTP_H264', NativeAudioPlaybackArea);
  const endings = [];
  const onEnded = (retry) => endings.push(retry);
  current.rerender({ onEnded });
  const first = globalThis.__h264Playback;
  current.rerender({ onEnded, request: { ...current.props.request, refresh: 1 } });
  const next = globalThis.__h264Playback;
  assert.equal(first.stopped, true);
  Object.defineProperties(first.video, {
    videoWidth: { value: 1280 }, videoHeight: { value: 720 }
  });
  testing.act(() => first.video.dispatchEvent(new window.Event('playing')));
  testing.act(() => first.onEnded(false));
  assert.deepEqual(current.reports, []);
  assert.deepEqual(endings, []);
  assert.equal(next.stopped, false);
  current.view.unmount();
  testing.act(() => next.onEnded(false));
  assert.deepEqual(endings, []);
});

test('reports mapped recording positions and replaces the clock on seek', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  assert.equal(globalThis.__h264Playback.options.onRecordingClock, undefined);
  const request = { ...current.props.request, parameters: { recordingid: 'recording' } };
  current.rerender({ request });
  const first = globalThis.__h264Playback;
  assert.equal(new URL(first.urls.url).searchParams.get('recordingid'), 'recording');
  first.options.onRecordingClock({ range: { start: 8, end: 20 }, mediaOrigin: 7.75 });
  Object.defineProperties(first.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 },
    buffered: { value: { length: 1, end: () => 2 } }
  });
  first.video.currentTime = 0.5;
  testing.act(() => first.video.dispatchEvent(new window.Event('playing')));
  const timeline = current.reports.at(-1).timeline;
  assert.equal(timeline.start, 8);
  assert.equal(timeline.end, 20);
  assert.equal(timeline.readCurrentTime(), 0.25);
  assert.equal(timeline.readBufferedTime(), 1.75);
  first.video.currentTime = 1;
  assert.equal(timeline.readCurrentTime(), 0.75);

  current.rerender({ request: { ...request, offset: 12 } });
  const next = globalThis.__h264Playback;
  assert.equal(first.stopped, true);
  assert.equal(next.offset, 12);
  first.options.onRecordingClock({ range: { start: 99 }, mediaOrigin: 99 });
  next.options.onRecordingClock({ range: { start: 12, end: 20 }, mediaOrigin: 12.5 });
  Object.defineProperties(next.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => next.video.dispatchEvent(new window.Event('playing')));
  const replacement = current.reports.at(-1).timeline;
  assert.equal(replacement.start, 12);
  assert.equal(replacement.readCurrentTime(), 0.5);
  assert.equal(replacement.readBufferedTime(), undefined);
});

test('does not report a guessed recording timeline without clock metadata', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  current.rerender({ request: {
    ...current.props.request, parameters: { recordingid: 'recording' }
  } });
  const stream = globalThis.__h264Playback;
  Object.defineProperties(stream.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  assert.deepEqual(current.reports, [{ el: stream.video, width: 640, height: 480, readMetrics: current.reports[0].readMetrics }]);
});

test('publishes recording metadata once even if playback was already reported', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  current.rerender({ request: {
    ...current.props.request, parameters: { recordingid: 'recording' }
  } });
  const stream = globalThis.__h264Playback;
  Object.defineProperties(stream.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  assert.equal(current.reports.length, 1);
  assert.equal(current.reports[0].timeline, undefined);
  testing.act(() => stream.options.onRecordingClock({
    range: { start: 8, end: 20 }, mediaOrigin: 7.75
  }));
  assert.equal(current.reports.length, 2);
  assert.equal(current.reports[1].timeline.start, 8);
  testing.act(() => stream.options.onRecordingClock({
    range: { start: 12 }, mediaOrigin: 12
  }));
  assert.equal(current.reports.length, 2);
});

test('reads native video metrics without publishing new playback properties', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  const stream = globalThis.__h264Playback;
  Object.defineProperties(stream.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
  const read = current.reports[0].readMetrics;
  assert.deepEqual(read(), {});
  stream.options.onMetrics({ encoding: 'H.264 (avc1.42c00a)', frameRate: 25, bitrate: 64000 });
  assert.deepEqual(read(), { encoding: 'H.264 (avc1.42c00a)', frameRate: 25, bitrate: 64000 });
  assert.equal(current.reports.length, 1);
  current.rerender({ request: { ...current.props.request, refresh: 1 } });
  assert.equal(stream.stopped, true);
  stream.options.onMetrics({ frameRate: 99 });
  assert.deepEqual(read(), {});
});

test('forwards opt-in command retries to both native RTSP formats', () => {
  const current = mount('RTP_H264', NativePlaybackArea);
  assert.equal(globalThis.__h264Playback.options.autoRetry, true);
  current.rerender({ autoRetry: false });
  assert.equal(globalThis.__h264Playback.options.autoRetry, false);
  current.rerender({ autoRetry: true });
  assert.equal(globalThis.__h264Playback.options.autoRetry, true);
  current.rerender({ request: { ...current.props.request, format: 'RTP_JPEG' } });
  assert.equal(globalThis.__jpegPlayback.autoRetry, true);
});

test('reports an open-ended live timeline for native H.264 with and without audio', () => {
  for (const Component of [NativePlaybackArea, NativeAudioPlaybackArea]) {
    const current = mount('RTP_H264', Component);
    const stream = globalThis.__h264Playback;
    Object.defineProperties(stream.video, {
      videoWidth: { value: 640, configurable: true },
      videoHeight: { value: 480 }
    });
    assert.equal(stream.options.onRecordingClock, undefined);
    stream.video.currentTime = 2;
    testing.act(() => stream.video.dispatchEvent(new window.Event('playing')));
    const timeline = current.reports[0].timeline;
    assert.equal(timeline.start, undefined);
    assert.equal(timeline.end, undefined);
    assert.equal(timeline.readCurrentTime(), 2);
    stream.video.currentTime = 3;
    assert.equal(timeline.readCurrentTime(), 3);
    Object.defineProperty(stream.video, 'videoWidth', { value: 1280 });
    testing.act(() => stream.video.dispatchEvent(new window.Event('resize')));
    assert.equal(current.reports[1].timeline, timeline);

    current.rerender({ request: { ...current.props.request, refresh: 1 } });
    const next = globalThis.__h264Playback;
    assert.equal(stream.stopped, true);
    Object.defineProperties(next.video, {
      videoWidth: { value: 640 }, videoHeight: { value: 480 }
    });
    testing.act(() => next.video.dispatchEvent(new window.Event('playing')));
    const replacement = current.reports.at(-1).timeline;
    assert.notEqual(replacement, timeline);
    assert.equal(replacement.readCurrentTime(), 0);
    current.view.unmount();
  }
});

test('retains the HTTP MP4 clock on resize and replaces it on refresh', () => {
  for (const format of ['MP4_H264', 'MP4_AV1']) {
    const current = mount(format);
    const first = globalThis.__mp4Playback;
    Object.defineProperties(first.video, {
      videoWidth: { value: 640, configurable: true },
      videoHeight: { value: 480 }
    });
    testing.act(() => first.video.dispatchEvent(new window.Event('playing')));
    const timeline = current.reports[0].timeline;
    first.video.currentTime = 3;
    Object.defineProperty(first.video, 'videoWidth', { value: 1280 });
    testing.act(() => first.video.dispatchEvent(new window.Event('resize')));
    assert.equal(current.reports[1].timeline, timeline);
    assert.equal(timeline.readCurrentTime(), 3);

    current.rerender({ request: { ...current.props.request, refresh: 1 } });
    const next = globalThis.__mp4Playback;
    assert.equal(first.stopped, true);
    Object.defineProperties(next.video, {
      videoWidth: { value: 640 }, videoHeight: { value: 480 }
    });
    testing.act(() => next.video.dispatchEvent(new window.Event('playing')));
    const replacement = current.reports.at(-1).timeline;
    assert.notEqual(replacement, timeline);
    assert.equal(replacement.readCurrentTime(), 0);
    current.view.unmount();
  }
});

test('shows live buffered progress for both HTTP MP4 formats without seeking', () => {
  for (const format of ['MP4_H264', 'MP4_AV1']) {
    const current = mount(format);
    const { video } = globalThis.__mp4Playback;
    let bufferedEnd = 4;
    Object.defineProperties(video, {
      videoWidth: { value: 640 }, videoHeight: { value: 480 },
      buffered: { value: { length: 1, end: () => bufferedEnd } }
    });
    video.currentTime = 2;
    testing.act(() => video.dispatchEvent(new window.Event('playing')));

    const seeks = [];
    const props = {
      format, videoProperties: current.reports[0], src: 'stream',
      duration: 20, parameters: {}, availableFormats: [format],
      onSeek: (offset) => seeks.push(offset)
    };
    const view = testing.render(React.createElement(PlayerControls, props));
    const layers = () => Array.from(view.container.querySelectorAll('div[style*="scaleX("]'));
    const fractions = () => layers().map((layer) => layer.style.transform);
    assert.deepEqual(fractions(), ['scaleX(0.5)', 'scaleX(1)']);
    assert.match(view.container.textContent, /LIVE/);

    bufferedEnd = 8;
    testing.act(() => video.dispatchEvent(new window.Event('progress')));
    assert.deepEqual(fractions(), ['scaleX(0.25)', 'scaleX(1)']);
    video.currentTime = 6;
    testing.act(() => video.dispatchEvent(new window.Event('timeupdate')));
    assert.deepEqual(fractions(), ['scaleX(0.75)', 'scaleX(1)']);

    const bar = layers()[0].parentElement.parentElement;
    bar.getBoundingClientRect = () => ({ left: 0, width: 100 });
    testing.fireEvent.click(bar, { clientX: 50 });
    testing.fireEvent(bar, new window.MouseEvent('pointerover', { bubbles: true }));
    testing.fireEvent(bar, new window.MouseEvent('pointermove', { clientX: 50, bubbles: true }));
    assert.deepEqual(seeks, []);
    assert.equal(bar.textContent, '');

    view.rerender(React.createElement(PlayerControls, { ...props, videoProperties: undefined }));
    assert.deepEqual(fractions(), ['scaleX(0)', 'scaleX(0)']);
    for (const imageFormat of ['JPEG', 'MJPEG', 'RTP_JPEG']) {
      view.rerender(React.createElement(PlayerControls, {
        ...props, format: imageFormat, videoProperties: undefined, duration: undefined
      }));
      assert.deepEqual(layers(), []);
    }
    view.unmount();
    current.view.unmount();
  }
});

test('retains RTSP recording progress and seeking', () => {
  const video = document.createElement('video');
  const seeks = [];
  Object.defineProperty(video, 'buffered', { value: { length: 1, end: () => 4 } });
  const props = {
    format: 'RTP_H264', src: 'recording', parameters: {}, availableFormats: ['RTP_H264'],
    videoProperties: {
      el: video, width: 640, height: 480,
      timeline: { start: 8, end: 20, readCurrentTime: () => 2 }
    },
    onSeek: (offset) => seeks.push(offset)
  };
  const view = testing.render(React.createElement(PlayerControls, props));
  const layers = Array.from(view.container.querySelectorAll('div[style*="scaleX("]'));
  assert.deepEqual(layers.map((layer) => layer.style.transform), ['scaleX(0.5)', 'scaleX(0.6)']);
  const bar = layers[0].parentElement.parentElement;
  bar.getBoundingClientRect = () => ({ left: 0, width: 100 });
  testing.fireEvent.click(bar, { clientX: 50 });
  assert.deepEqual(seeks, [10]);

  view.rerender(React.createElement(PlayerControls, {
    ...props, videoProperties: {
      ...props.videoProperties, timeline: { readCurrentTime: () => 2 }
    }
  }));
  assert.deepEqual(layers.map((layer) => layer.style.transform), ['scaleX(0.5)', 'scaleX(1)']);
  assert.match(view.container.textContent, /LIVE/);
  testing.fireEvent.click(bar, { clientX: 50 });
  assert.deepEqual(seeks, [10]);
  view.unmount();
});

test('shows volume only when an audio track was selected for the active request', () => {
  const current = mount('RTP_H264', NativeAudioPlaybackArea);
  const first = globalThis.__h264Playback;
  first.options.onAudioSelected(false);
  Object.defineProperties(first.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => first.video.dispatchEvent(new window.Event('playing')));
  assert.equal(first.options.audio, true);
  assert.equal(current.reports[0].volume, undefined);
  assert.equal(current.reports[0].timeline.readCurrentTime(), 0);

  current.rerender({ request: { ...current.props.request, refresh: 1 } });
  const next = globalThis.__h264Playback;
  assert.equal(first.stopped, true);
  first.options.onAudioSelected(true);
  next.options.onAudioSelected(true);
  Object.defineProperties(next.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => next.video.dispatchEvent(new window.Event('playing')));
  assert.equal(current.reports.at(-1).volume, 0);

  current.rerender({ request: { ...current.props.request, refresh: 2 } });
  const silent = globalThis.__h264Playback;
  next.options.onAudioSelected(true);
  silent.options.onAudioSelected(false);
  Object.defineProperties(silent.video, {
    videoWidth: { value: 640 }, videoHeight: { value: 480 }
  });
  testing.act(() => silent.video.dispatchEvent(new window.Event('playing')));
  assert.equal(current.reports.at(-1).volume, undefined);
});

test('keeps the mute button and slider available in both audio states', () => {
  let toggled = 0;
  const props = {
    format: 'RTP_H264', src: 'stream', parameters: {}, availableFormats: ['RTP_H264'],
    volume: 0.45, muted: true, audioBlocked: true, onToggleMute: () => toggled++
  };
  const view = testing.render(React.createElement(PlayerControls, props));
  const button = view.getByRole('button', { name: 'Unmute audio' });
  assert.equal(view.getByRole('slider').value, '0.45');
  testing.fireEvent.click(button);
  assert.equal(toggled, 1);
  view.rerender(React.createElement(PlayerControls, { ...props, muted: false, audioBlocked: false }));
  assert.equal(view.getByRole('button', { name: 'Mute audio' }), button);
  assert.equal(view.getByRole('slider').value, '0.45');
  testing.fireEvent.click(button);
  assert.equal(toggled, 2);
  view.rerender(React.createElement(PlayerControls, { ...props, audioBlocked: false }));
  assert.equal(view.getByRole('button', { name: 'Unmute audio' }), button);
  view.rerender(React.createElement(PlayerControls, { ...props, volume: undefined }));
  assert.equal(view.queryByRole('button', { name: /mute audio/i }), null);
  assert.equal(view.queryByRole('slider'), null);
  view.unmount();
});
