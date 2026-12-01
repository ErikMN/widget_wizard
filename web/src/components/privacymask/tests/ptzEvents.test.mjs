import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createServer } from 'vite';

let server;
let subscribeCameraPtzEvents;

before(async () => {
  globalThis.window = {};
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true }
  });
  ({ subscribeCameraPtzEvents } = await server.ssrLoadModule(
    '/src/components/privacymask/ptzEvents.ts'
  ));
});

after(async () => {
  await server?.close();
  delete globalThis.window;
});

function setup(t, session = async () => new Response('test-session')) {
  const timers = new Map();
  const sockets = [];
  let nextTimer = 0;
  const fakeWindow = {
    location: { protocol: 'https:', host: 'camera.example' },
    setTimeout(callback, delay) {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(id) {
      timers.delete(id);
    }
  };
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(message) {
      this.sent.push(JSON.parse(message));
    }
    close() {
      this.closed = true;
    }
    event(channel, moving) {
      this.onmessage?.({
        data: JSON.stringify({
          method: 'events:notify',
          params: {
            notification: {
              topic: `tns1:PTZController/tnsaxis:Move/Channel_${channel}`,
              message: { data: { is_moving: moving } }
            }
          }
        })
      });
    }
  }
  t.mock.property(globalThis, 'window', fakeWindow, { writable: true });
  t.mock.property(globalThis, 'WebSocket', FakeWebSocket, { writable: true });
  const fetch = t.mock.method(globalThis, 'fetch', session);
  const onState = t.mock.fn();
  const onError = t.mock.fn();
  const nextTimerWithDelay = (delay) => {
    const [id, timer] =
      [...timers].find(([, candidate]) => candidate.delay === delay) ?? [];
    assert.ok(timer, `expected a ${delay}ms timer`);
    timers.delete(id);
    timer.callback();
  };
  return {
    timers,
    sockets,
    fetch,
    onState,
    onError,
    nextTimerWithDelay,
    subscribe: () => subscribeCameraPtzEvents('1', onState, onError)
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('subscribes to camera movement, filters channels and closes cleanly', async (t) => {
  const h = setup(t);
  const unsubscribe = h.subscribe();
  await flush();
  const socket = h.sockets[0];
  assert.ok(
    socket.url.startsWith('wss://camera.example/vapix/ws-data-stream?')
  );
  assert.equal(new URL(socket.url).searchParams.get('sources'), 'events');
  socket.onopen();
  assert.equal(
    socket.sent[0].params.eventFilterList[0].topicFilter,
    'tns1:PTZController/tnsaxis:Move//.'
  );
  socket.event('2', '1');
  socket.event('1', '0');
  socket.event('1', '1');
  socket.event('1', '0');
  assert.deepEqual(
    h.onState.mock.calls.map((call) => call.arguments[0]),
    [false, true, false]
  );
  assert.equal(h.onError.mock.callCount(), 0);
  assert.equal(h.timers.size, 0);
  unsubscribe();
  assert.equal(socket.closed, true);
  assert.equal(h.timers.size, 0);
});

test('reports disconnects once, retries with backoff and restores event state', async (t) => {
  const h = setup(t);
  const unsubscribe = h.subscribe();
  await flush();
  h.sockets[0].event('1', '0');
  h.sockets[0].onclose();
  assert.equal(h.onError.mock.callCount(), 1);
  h.nextTimerWithDelay(5000);
  await flush();
  h.sockets[1].onerror();
  assert.equal(h.onError.mock.callCount(), 1);
  h.nextTimerWithDelay(10000);
  await flush();
  h.sockets[2].event('1', '1');
  assert.equal(h.onState.mock.calls.at(-1).arguments[0], true);
  h.sockets[2].onclose();
  assert.equal(h.onError.mock.callCount(), 2);
  h.nextTimerWithDelay(5000);
  await flush();
  assert.equal(h.sockets.length, 4);
  unsubscribe();
  assert.equal(h.timers.size, 0);
});

test('treats missing initial state and invalid movement events as failures', async (t) => {
  const h = setup(t);
  const unsubscribe = h.subscribe();
  await flush();
  h.nextTimerWithDelay(10000);
  assert.match(h.onError.mock.calls[0].arguments[0].message, /timed out/);
  h.nextTimerWithDelay(5000);
  await flush();
  h.sockets[1].event('1', 'invalid');
  assert.equal(h.onState.mock.callCount(), 0);
  assert.equal(h.onError.mock.callCount(), 1);
  unsubscribe();
  assert.equal(h.timers.size, 0);
});

test('rejects malformed event messages without exposing stale state', async (t) => {
  const h = setup(t);
  const unsubscribe = h.subscribe();
  await flush();
  h.sockets[0].event('1', '0');
  h.sockets[0].onmessage({ data: 'null' });
  assert.equal(h.onError.mock.callCount(), 1);
  assert.equal(h.sockets[0].closed, true);
  unsubscribe();
});

test('rejects invalid session responses without opening a socket', async (t) => {
  const h = setup(t, async () => new Response('<html>Login</html>'));
  const unsubscribe = h.subscribe();
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.match(h.onError.mock.calls[0].arguments[0].message, /Invalid/);
  assert.ok([...h.timers.values()].some((timer) => timer.delay === 5000));
  unsubscribe();
  assert.equal(h.timers.size, 0);
});

test('closing the page cancels an in-flight event session', async (t) => {
  let resolveSession;
  const session = new Promise((resolve) => {
    resolveSession = resolve;
  });
  const h = setup(t, () => session);
  const unsubscribe = h.subscribe();
  const signal = h.fetch.mock.calls[0].arguments[1].signal;
  unsubscribe();
  assert.equal(signal.aborted, true);
  resolveSession(new Response('test-session'));
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.onError.mock.callCount(), 0);
  assert.equal(h.timers.size, 0);
});
