/* AAC configuration for MPEG4-GENERIC RTP.
 *
 * RFC 3640 sections 3.3.6 and 4.1 describe the AAC-hbr mode and
 * its format parameters. ISO/IEC 14496-3 defines AudioSpecificConfig
 * and GASpecificConfig. Support non-interleaved Main and LC audio
 * with mono or stereo channel configurations.
 */
import type { SdpPayload } from '../sdp';

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350
];

export interface AacFormat {
  readonly payloadType: number;
  readonly audioSpecificConfig: Uint8Array;
  readonly sampleRate: number;
  readonly channels: number;
  /* Samples per access unit, also its duration in RTP ticks. */
  readonly frameDuration: number;
  readonly codec: string;
  readonly bitrate?: number;
}

const readParameters = (value: string | undefined): Map<string, string> => {
  const parameters = new Map<string, string>();
  for (const field of (value ?? '').split(';')) {
    const entry = field.trim();
    if (!entry) {
      continue;
    }
    const separator = entry.indexOf('=');
    const name = entry.slice(0, separator).trim().toLowerCase();
    const setting = entry.slice(separator + 1).trim();
    if (separator < 1 || !name || !setting || parameters.has(name)) {
      throw new Error('Invalid or duplicate AAC format parameter');
    }
    parameters.set(name, setting);
  }
  return parameters;
};

const readConfiguration = (value: string | undefined) => {
  if (!value || !/^(?:[0-9a-f]{2}){2,8}$/i.test(value)) {
    throw new Error('Invalid or unsupported AAC AudioSpecificConfig');
  }
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  let position = 0;
  const read = (count: number) => {
    if (position + count > bytes.length * 8) {
      throw new Error('Truncated AAC AudioSpecificConfig');
    }
    let result = 0;
    for (let i = 0; i < count; i++, position++) {
      result =
        result * 2 + ((bytes[position >> 3] >> (7 - (position & 7))) & 1);
    }
    return result;
  };

  const objectType = read(5);
  if (objectType !== 1 && objectType !== 2) {
    throw new Error('Unsupported AAC audio object type');
  }
  const frequencyIndex = read(4);
  const sampleRate =
    frequencyIndex === 15 ? read(24) : SAMPLE_RATES[frequencyIndex];
  const channels = read(4);
  if (!sampleRate || (channels !== 1 && channels !== 2)) {
    throw new Error('Unsupported AAC sample rate or channel configuration');
  }

  const frameDuration = read(1) ? 960 : 1024;
  if (read(1) || read(1)) {
    throw new Error('Unsupported AAC GASpecificConfig');
  }

  /* A backward-compatible sync extension can explicitly disable SBR.
   * Preserve it, as produced by the FFmpeg AAC encoder. Enabled SBR
   * changes the effective sample rate and is not supported here.
   */
  if (bytes.length * 8 - position >= 17) {
    if (read(11) !== 0x2b7 || read(5) !== 5 || read(1) !== 0) {
      throw new Error('Unsupported AAC sync extension');
    }
  }
  const padding = bytes.length * 8 - position;
  if (padding > 7 || read(padding) !== 0) {
    throw new Error('Invalid or unsupported AAC configuration extension');
  }
  return {
    audioSpecificConfig: bytes,
    sampleRate,
    channels,
    frameDuration,
    codec: `mp4a.40.${objectType}`
  };
};

export const parseAacFormat = (
  payload: SdpPayload,
  options?: { readonly allowMissingStreamType: boolean }
): AacFormat => {
  if (payload.encoding !== 'MPEG4-GENERIC') {
    throw new Error('Unsupported AAC RTP encoding');
  }
  const parameters = readParameters(payload.formatParameters);
  const number = (name: string): number | undefined => {
    const value = parameters.get(name);
    if (value === undefined) {
      return undefined;
    }
    const result = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(result)) {
      throw new Error('Invalid AAC format parameter: ' + name);
    }
    return result;
  };
  const profile = number('profile-level-id');
  const streamType = number('streamtype');
  if (
    parameters.get('mode')?.toLowerCase() !== 'aac-hbr' ||
    (streamType !== 5 &&
      !(streamType === undefined && options?.allowMissingStreamType)) ||
    profile === undefined ||
    profile > 255 ||
    number('sizelength') !== 13 ||
    number('indexlength') !== 3 ||
    number('indexdeltalength') !== 3
  ) {
    throw new Error('Unsupported AAC RTP format');
  }
  if (
    parameters.has('constantsize') ||
    parameters.has('streamstateindication')
  ) {
    throw new Error('Invalid AAC RTP format parameter');
  }
  for (const name of [
    'ctsdeltalength',
    'dtsdeltalength',
    'randomaccessindication',
    'auxiliarydatasizelength',
    'maxdisplacement',
    'de-interleavebuffersize'
  ]) {
    if ((number(name) ?? 0) !== 0) {
      throw new Error('Unsupported AAC RTP format parameter: ' + name);
    }
  }
  const objectType = number('objecttype');
  if (objectType !== undefined && objectType !== 0x40) {
    throw new Error('Unsupported AAC object type indication');
  }
  const configuration = readConfiguration(parameters.get('config'));
  const duration = number('constantduration');
  if (
    payload.clockRate !== configuration.sampleRate ||
    payload.channels !== configuration.channels ||
    (duration !== undefined && duration !== configuration.frameDuration)
  ) {
    throw new Error('Inconsistent AAC RTP configuration');
  }
  const bitrate = number('bitrate');
  if (bitrate !== undefined && (bitrate < 1 || bitrate > 0xffffffff)) {
    throw new Error('Invalid AAC bitrate');
  }
  return { payloadType: payload.payloadType, ...configuration, bitrate };
};
