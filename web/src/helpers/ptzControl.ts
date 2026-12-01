import { serverGet } from './cgihelper';

type Control = 'panTilt' | 'zoom';
type MovementListener = (moving: boolean) => void;

interface ControlState {
  active: boolean;
  command: number;
}

interface ChannelState {
  panTilt: ControlState;
  zoom: ControlState;
  listeners: Set<MovementListener>;
}

const channels = new Map<string, ChannelState>();

const getChannel = (channel: string): ChannelState => {
  let state = channels.get(channel);
  if (!state) {
    state = {
      panTilt: { active: false, command: 0 },
      zoom: { active: false, command: 0 },
      listeners: new Set()
    };
    channels.set(channel, state);
  }
  return state;
};

const setActive = (state: ChannelState, control: Control, active: boolean) => {
  const wasMoving = state.panTilt.active || state.zoom.active;
  state[control].active = active;
  const moving = state.panTilt.active || state.zoom.active;
  if (moving !== wasMoving) {
    state.listeners.forEach((listener) => listener(moving));
  }
};

/* These are local control notifications, not a camera event connection. */
export const subscribePtzMovement = (
  channel: string,
  listener: MovementListener
): (() => void) => {
  const state = getChannel(channel);
  state.listeners.add(listener);
  listener(state.panTilt.active || state.zoom.active);
  return () => {
    state.listeners.delete(listener);
  };
};

const sendCommand = (
  channel: string,
  control: Control,
  active: boolean,
  url: string
): void => {
  const state = getChannel(channel);
  const command = ++state[control].command;
  if (active) {
    setActive(state, control, true);
  }
  void serverGet(url)
    .then(async (response: Response) => {
      if (!response.ok) {
        throw new Error(`PTZ command: HTTP ${response.status}`);
      }
      const text = (await response.text()).trim();
      if (text.startsWith('Error')) {
        throw new Error(text);
      }
      /* Wait for the stop reply, and ignore it if a newer command was sent. */
      if (!active && command === state[control].command) {
        setActive(state, control, false);
      }
    })
    .catch((error: unknown) => console.error('PTZ command failed:', error));
};

export const sendPtzMove = (
  pan: number,
  tilt: number,
  channel: string
): void => {
  sendCommand(
    channel,
    'panTilt',
    pan !== 0 || tilt !== 0,
    `/axis-cgi/com/ptz.cgi?camera=${channel}&continuouspantiltmove=${pan},${tilt}`
  );
};

export const sendPtzZoom = (speed: number, channel: string): void => {
  sendCommand(
    channel,
    'zoom',
    speed !== 0,
    `/axis-cgi/com/ptz.cgi?camera=${channel}&continuouszoommove=${speed}`
  );
};
