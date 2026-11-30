/* ISO BMFF box encoding, using big-endian integers. */
export const joinBytes = (
  ...parts: readonly Uint8Array[]
): Uint8Array<ArrayBuffer> => {
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
  if (size > 0xffffffff) {
    throw new Error('MP4 data exceeds 32-bit size');
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.byteLength;
  }
  return data;
};

const checkUnsigned = (value: number, maximum: number) => {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new Error('MP4 unsigned integer out of range');
  }
};

export const u8 = (...values: number[]) => {
  for (const value of values) {
    checkUnsigned(value, 0xff);
  }
  return Uint8Array.from(values);
};

export const u16 = (value: number) => {
  checkUnsigned(value, 0xffff);
  const data = new Uint8Array(2);
  new DataView(data.buffer).setUint16(0, value);
  return data;
};

export const u32 = (value: number) => {
  checkUnsigned(value, 0xffffffff);
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, value);
  return data;
};

export const i32 = (value: number) => {
  if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new Error('MP4 signed integer out of range');
  }
  const data = new Uint8Array(4);
  new DataView(data.buffer).setInt32(0, value);
  return data;
};

export const u64 = (value: bigint) => {
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new Error('MP4 64-bit integer out of range');
  }
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, value);
  return data;
};

export const ascii = (value: string) => {
  const bytes = Array.from(value, (character) => character.charCodeAt(0));
  if (bytes.some((byte) => byte > 0x7f)) {
    throw new Error('MP4 text must be ASCII');
  }
  return Uint8Array.from(bytes);
};

export const box = (type: string, ...parts: readonly Uint8Array[]) => {
  if (!/^[ -~]{4}$/.test(type)) {
    throw new Error('Invalid MP4 box type');
  }
  const size = 8 + parts.reduce((sum, part) => sum + part.byteLength, 0);
  return joinBytes(u32(size), ascii(type), ...parts);
};

export const fullBox = (
  type: string,
  version: number,
  flags: number,
  ...parts: readonly Uint8Array[]
) => {
  checkUnsigned(flags, 0xffffff);
  return box(
    type,
    u8(version, flags >> 16, (flags >> 8) & 0xff, flags & 0xff),
    ...parts
  );
};
