/* Listens for pan, tilt and zoom movement on the selected camera channel.
 * The first event reports whether the camera is already moving. Later
 * events report changes, even when another client moves the camera.
 * If the connection drops, the subscriber reports the failure and retries
 * with longer delays.
 */
const RETRY_INITIAL_MS = 5000;
const RETRY_MAX_MS = 60000;
const CONNECT_TIMEOUT_MS = 10000;

const subscription = {
  apiVersion: '1.0',
  method: 'events:configure',
  params: {
    eventFilterList: [{ topicFilter: 'tns1:PTZController/tnsaxis:Move//.' }]
  }
};

interface EventMessage {
  method?: string;
  error?: unknown;
  params?: {
    notification?: {
      topic?: string;
      message?: { data?: { is_moving?: unknown } };
    };
  };
}

export const subscribeCameraPtzEvents = (
  channel: string,
  onState: (moving: boolean) => void,
  onError: (error: Error) => void
): (() => void) => {
  let stopped = false;
  let socket: WebSocket | undefined;
  let controller: AbortController | undefined;
  let retryTimer: number | undefined;
  let connectTimer: number | undefined;
  let retryDelay = RETRY_INITIAL_MS;
  let reportedFailure = false;

  const disconnect = () => {
    window.clearTimeout(connectTimer);
    controller?.abort();
    controller = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
      socket = undefined;
    }
  };

  const fail = (error: Error) => {
    if (stopped || retryTimer !== undefined) {
      return;
    }
    disconnect();
    if (!reportedFailure) {
      reportedFailure = true;
      onError(error);
    }
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      void connect();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  };

  const connect = async () => {
    const request = new AbortController();
    controller = request;
    connectTimer = window.setTimeout(
      () => fail(new Error('PTZ event connection timed out')),
      CONNECT_TIMEOUT_MS
    );
    try {
      const response = await fetch('/axis-cgi/wssession.cgi', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: request.signal
      });
      if (!response.ok) {
        throw new Error(`PTZ event session: HTTP ${response.status}`);
      }
      const token = (await response.text()).trim();
      if (!token || /[\s<>]/.test(token)) {
        throw new Error('Invalid PTZ event session response');
      }
      if (stopped || request.signal.aborted) {
        return;
      }
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const query = new URLSearchParams({
        wssession: token,
        sources: 'events'
      });
      socket = new WebSocket(
        `${protocol}://${window.location.host}/vapix/ws-data-stream?${query}`
      );
      socket.onopen = () => socket?.send(JSON.stringify(subscription));
      socket.onmessage = (event: MessageEvent<string>) => {
        let message: EventMessage;
        try {
          message = JSON.parse(event.data);
        } catch {
          fail(new Error('Invalid PTZ event response'));
          return;
        }
        if (!message || typeof message !== 'object') {
          fail(new Error('Invalid PTZ event response'));
          return;
        }
        if (message.error) {
          fail(new Error('PTZ event subscription was rejected'));
          return;
        }
        const notification = message.params?.notification;
        if (
          notification?.topic !==
          `tns1:PTZController/tnsaxis:Move/Channel_${channel}`
        ) {
          return;
        }
        const moving = notification.message?.data?.is_moving;
        if (moving !== '0' && moving !== '1') {
          fail(new Error('Invalid PTZ movement event'));
          return;
        }
        window.clearTimeout(connectTimer);
        retryDelay = RETRY_INITIAL_MS;
        reportedFailure = false;
        onState(moving === '1');
      };
      socket.onerror = () => fail(new Error('PTZ event connection failed'));
      socket.onclose = () => fail(new Error('PTZ event connection closed'));
    } catch (error) {
      if (!stopped && !request.signal.aborted) {
        fail(error instanceof Error ? error : new Error('PTZ events failed'));
      }
    }
  };

  void connect();
  return () => {
    stopped = true;
    window.clearTimeout(retryTimer);
    disconnect();
  };
};
