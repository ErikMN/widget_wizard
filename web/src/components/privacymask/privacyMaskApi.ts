/* Camera requests for privacy masks.
 *
 * - privacymask.cgi adds, moves, removes and lists masks. It answers with an
 *   empty response on success and a text starting with "Error" on failure.
 * - param.cgi is needed to enable/disable, rename and change the look of
 *   masks, because privacymask.cgi does not support those changes.
 * - com/ptz.cgi reports the camera position so masks can follow PTZ movement.
 */
import { P_CGI, PM_CGI } from '../constants';
import {
  MaskColor,
  MaskPoint,
  MaskReferenceFrame,
  PrivacyMask
} from './privacyMaskInterfaces';
import { parseMaskList, toPxPolygon } from './privacyMaskUtils';

const REQUEST_TIMEOUT_MS = 10000;

const fetchText = async (
  url: string,
  signal?: AbortSignal
): Promise<string> => {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url.split('?')[0]}`);
  }
  return text;
};

/* Throw an error with the camera's message if a request failed */
const assertCgiSuccess = (text: string): void => {
  const trimmed = text.trim();
  if (trimmed.startsWith('Error')) {
    const message = trimmed
      .replace(/^Error:?\s*/, '')
      .replace(/^privacy_mask:\s*/, '')
      .trim();
    throw new Error(message || 'Privacy mask operation failed');
  }
};

/* Turn param.cgi output (one "name=value" per line) into an object */
const parseParamList = (text: string): Record<string, string> => {
  const values: Record<string, string> = {};
  text.split('\n').forEach((line) => {
    const index = line.indexOf('=');
    if (index > 0) {
      values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
  });
  return values;
};

/* Request parameters that make the camera use sensor coordinates */
const frameParams = (frame: MaskReferenceFrame): URLSearchParams =>
  new URLSearchParams({
    imagesource: String(frame.source),
    imagerotation: '0',
    imageresolution: `${frame.width}x${frame.height}`
  });

/* List all masks, with points in sensor coordinates */
export async function apiListPrivacyMasks(
  frame: MaskReferenceFrame,
  signal?: AbortSignal
): Promise<PrivacyMask[]> {
  const params = frameParams(frame);
  params.set('query', 'listpxjson');
  const text = await fetchText(`${PM_CGI}?${params.toString()}`, signal);
  assertCgiSuccess(text);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Invalid privacy mask list response');
  }
  const masks = parseMaskList(json);
  if (!masks) {
    throw new Error('Invalid privacy mask list response');
  }
  return masks;
}

export interface PtzPosition {
  pan: number;
  tilt: number;
  zoom: number;
}

/* Ignore focus and other fields: only pan, tilt and zoom move mask points. */
export async function apiGetPtzPosition(
  channel: string,
  signal?: AbortSignal
): Promise<PtzPosition> {
  const params = new URLSearchParams({ query: 'position', camera: channel });
  const text = await fetchText(
    `/axis-cgi/com/ptz.cgi?${params.toString()}`,
    signal
  );
  assertCgiSuccess(text);
  const values = parseParamList(text);
  const position = {
    pan: Number(values.pan),
    tilt: Number(values.tilt),
    zoom: Number(values.zoom)
  };
  if (
    ['pan', 'tilt', 'zoom'].some((key) => !values[key]?.trim()) ||
    !Object.values(position).every(Number.isFinite)
  ) {
    throw new Error('Invalid PTZ position response');
  }
  return position;
}

/* Add a privacy mask */
export async function apiAddPrivacyMask(
  frame: MaskReferenceFrame,
  name: string,
  points: MaskPoint[]
): Promise<void> {
  const params = frameParams(frame);
  params.set('action', 'add');
  params.set('name', name);
  params.set('pxpolygon', toPxPolygon(points));
  assertCgiSuccess(await fetchText(`${PM_CGI}?${params.toString()}`));
}

/* Change the shape of a mask. Masks are identified by name. */
export async function apiUpdatePrivacyMask(
  frame: MaskReferenceFrame,
  name: string,
  points: MaskPoint[]
): Promise<void> {
  const params = frameParams(frame);
  params.set('action', 'update');
  params.set('name', name);
  params.set('pxpolygon', toPxPolygon(points));
  assertCgiSuccess(await fetchText(`${PM_CGI}?${params.toString()}`));
}

/* Remove a mask by name from the selected image source. */
export async function apiRemovePrivacyMask(
  source: number,
  name: string
): Promise<void> {
  const params = new URLSearchParams({
    action: 'remove',
    imagesource: String(source),
    name
  });
  assertCgiSuccess(await fetchText(`${PM_CGI}?${params.toString()}`));
}

/* Change camera parameters. Throws unless the camera answers "OK". */
export async function apiUpdateMaskParams(
  values: Record<string, string>
): Promise<void> {
  const params = new URLSearchParams({ action: 'update' });
  Object.entries(values).forEach(([key, value]) => params.append(key, value));
  const text = (await fetchText(`${P_CGI}?${params.toString()}`)).trim();
  if (text !== 'OK') {
    throw new Error(text.replace(/^#\s*/, '') || 'Failed to update parameters');
  }
}

/* Parameter group holding the mask settings for a channel */
const maskWindowsGroup = (source: number) =>
  `root.Image.I${source}.Overlay.MaskWindows`;

/* Enable or disable a mask. A mask with id 3 is stored in parameter group M3. */
export const apiSetPrivacyMaskEnabled = (
  source: number,
  id: number,
  enabled: boolean
) =>
  apiUpdateMaskParams({
    [`${maskWindowsGroup(source)}.M${id}.Enabled`]: enabled ? 'yes' : 'no'
  });

/* Rename a mask (privacymask.cgi silently ignores rename requests) */
export const apiRenamePrivacyMask = (
  source: number,
  id: number,
  name: string
) => apiUpdateMaskParams({ [`${maskWindowsGroup(source)}.M${id}.Name`]: name });

/* Change the color or mosaic size used by all masks on the channel */
export const apiSetPrivacyMaskAppearance = (
  source: number,
  values: { color?: MaskColor; mosaicScale?: number }
) => {
  const update: Record<string, string> = {};
  if (values.color !== undefined) {
    update[`${maskWindowsGroup(source)}.Color`] = values.color;
  }
  if (values.mosaicScale !== undefined) {
    update[`${maskWindowsGroup(source)}.MosaicScale`] = String(
      values.mosaicScale
    );
  }
  return apiUpdateMaskParams(update);
};

/* Read the camera's image rotation setting.
 * When sourceRotation is true, this rotation applies to every video stream and
 * the rotation chosen in the player settings is ignored by the camera.
 */
export async function apiGetSourceRotation(
  source: number
): Promise<{ sourceRotation: boolean; rotation: string } | null> {
  const params = new URLSearchParams({
    action: 'list',
    group: `root.ImageSource.I${source}`
  });
  try {
    const text = await fetchText(`${P_CGI}?${params.toString()}`);
    const values = parseParamList(text);
    const prefix = `root.ImageSource.I${source}`;
    if (values[`${prefix}.Rotation`] === undefined) {
      return null;
    }
    return {
      sourceRotation: values[`${prefix}.SourceRotation`] === 'yes',
      rotation: values[`${prefix}.Rotation`]
    };
  } catch {
    return null;
  }
}

/* Read the current mask color and mosaic scale */
export async function apiGetPrivacyMaskAppearance(
  source: number
): Promise<{ color: string; mosaicScale: number } | null> {
  const group = maskWindowsGroup(source);
  const params = new URLSearchParams({ action: 'list', group });
  try {
    const text = await fetchText(`${P_CGI}?${params.toString()}`);
    const values = parseParamList(text);
    const color = values[`${group}.Color`];
    const mosaicScale = parseInt(values[`${group}.MosaicScale`] ?? '', 10);
    if (!color || !Number.isFinite(mosaicScale)) {
      return null;
    }
    return { color, mosaicScale };
  } catch {
    return null;
  }
}

/* Read the allowed mosaic sizes, which differ between cameras */
export async function apiGetMosaicScaleRange(
  source: number
): Promise<{ min: number; max: number } | null> {
  const params = new URLSearchParams({
    action: 'listdefinitions',
    listformat: 'xmlschema',
    group: `Image.I${source}.Overlay.MaskWindows.MosaicScale`
  });
  try {
    const text = await fetchText(`${P_CGI}?${params.toString()}`);
    const match = /<int\s+min="(\d+)"\s+max="(\d+)"/.exec(text);
    if (!match) {
      return null;
    }
    return { min: parseInt(match[1], 10), max: parseInt(match[2], 10) };
  } catch {
    return null;
  }
}
