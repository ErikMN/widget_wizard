import { serverGet } from './cgihelper';

type Control = 'panTilt' | 'zoom';
type MovementListener = (moving: boolean, error?: Error) => void;

export const getPtzCapabilities = (
  parameters: Record<string, string> | null,
  channel: string
) => {
  const supports = (axis: string) =>
    parameters?.[`root.PTZ.Support.S${channel}.Continuous${axis}`] === 'true' &&
    parameters?.[`root.PTZ.Various.V${channel}.${axis}Enabled`] !== 'false';
  return {
    pan: supports('Pan'),
    tilt: supports('Tilt'),
    zoom: supports('Zoom')
  };
};

interface ControlState {
  active: boolean;
  confirmedActive: boolean;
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
      panTilt: { active: false, confirmedActive: false, command: 0 },
      zoom: { active: false, confirmedActive: false, command: 0 },
      listeners: new Set()
    };
    channels.set(channel, state);
  }
  return state;
};

const setActive = (
  state: ChannelState,
  control: Control,
  active: boolean,
  error?: Error
) => {
  const wasMoving = state.panTilt.active || state.zoom.active;
  state[control].active = active;
  const moving = state.panTilt.active || state.zoom.active;
  if (moving !== wasMoving || error) {
    state.listeners.forEach((listener) => listener(moving, error));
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
      if (command === state[control].command) {
        state[control].confirmedActive = active;
        if (!active) {
          setActive(state, control, false);
        }
      }
    })
    .catch((error: unknown) => {
      console.error('PTZ command failed:', error);
      if (command === state[control].command) {
        /* A rejected start must undo optimistic hiding, not look like a stop. */
        setActive(
          state,
          control,
          active ? state[control].confirmedActive : state[control].active,
          error instanceof Error ? error : new Error('PTZ command failed')
        );
      }
    });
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
