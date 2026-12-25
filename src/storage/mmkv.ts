// MMKV files (react-native-mmkv 2–4, MMKV core 1.x–2.x, unencrypted), read and written without MMKV.
//
// `<id>` (e.g. `mmkv.default`):
//   fixed32 LE  actual size (0 in newer files: it then lives in `<id>.crc`)
//   varint      the item-size placeholder MMKV's full write puts first (ignored)
//   repeated:   varint keyLength, key (UTF-8), varint valueLength, value bytes
// A later entry for a key replaces an earlier one (MMKV appends); a zero-length value deletes it.
// Values are MMKV-encoded: a string is varint length + UTF-8, a bool or int a varint, a double 8
// bytes LE.
//
// `<id>.crc` (MMKVMetaInfo): fixed32 crc, version, sequence, a 16-byte IV, then fixed32 actualSize,
// lastActualSize, lastCrc. A written file carries the CRC-32 of its items and their size as both
// the current and the last confirmed values, so MMKV loads it instead of treating it as corrupt.

import { crc32 } from "node:zlib";

import type { Store, Value } from "./kv.ts";

const META = { crc: 0, version: 4, sequence: 8, actualSize: 28, lastActualSize: 32, lastCrc: 36, size: 4096 } as const;
const VERSION_FLAG = 4; // The meta has actualSize and flags.
const ITEM_SIZE_HOLDER = 0x00ffffff;
const PAGE = 16 * 1024; // Data files are page-sized; 16 KB covers iOS arm64 and Android.

const readVarint = (buf: Buffer, offset: number): { value: number; next: number } => {
  let result = 0;
  let shift = 0;
  for (let pos = offset; pos < buf.length && shift <= 63; shift += 7) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
  }
  throw new Error(`bad varint at ${offset}`);
};

const varint = (value: number): Buffer => {
  const bytes: number[] = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest > 0);
  return Buffer.from(bytes);
};

const lengthPrefixed = (bytes: Buffer) => Buffer.concat([varint(bytes.length), bytes]);

const actualSizeOf = (data: Buffer, meta?: Buffer | null) => {
  const header = data.readUInt32LE(0);
  if (header > 0) return header;
  if (meta && meta.length >= META.actualSize + 4) {
    const size = meta.readUInt32LE(META.actualSize);
    if (size > 0) return size;
  }
  return data.length - 4;
};

/** key → raw value bytes, as the app would read them. */
export const readEntries = (data: Buffer, meta?: Buffer | null): Map<string, Buffer> => {
  const end = Math.min(4 + actualSizeOf(data, meta), data.length);
  const entries = new Map<string, Buffer>();
  let pos = readVarint(data, 4).next;
  while (pos < end) {
    const keyLength = readVarint(data, pos);
    if (keyLength.value === 0) break;
    const key = data.toString("utf8", keyLength.next, keyLength.next + keyLength.value);
    const valueLength = readVarint(data, keyLength.next + keyLength.value);
    const value = data.subarray(valueLength.next, valueLength.next + valueLength.value);
    pos = valueLength.next + valueLength.value;
    if (value.length === 0) entries.delete(key);
    else entries.set(key, value);
  }
  return entries;
};

/** A value written with `set(key, string)`, or null when it isn't one. */
const decodeString = (value: Buffer): string | null => {
  try {
    const length = readVarint(value, 0);
    if (length.next + length.value !== value.length) return null;
    const text = value.toString("utf8", length.next);
    return Buffer.byteLength(text) === length.value ? text : null;
  } catch {
    return null;
  }
};

/** Best effort, as MMKV stores no types: a string, else a double, else a varint, else bytes. */
export const decodeValue = (value: Buffer): Value => {
  const text = decodeString(value);
  if (text !== null) return { type: "string", value: text };
  if (value.length === 8) return { type: "double", value: value.readDoubleLE(0) };
  try {
    const number = readVarint(value, 0);
    if (number.next === value.length) return { type: "varint", value: number.value };
  } catch {}
  return { type: "bytes", value: value.toString("base64") };
};

export const encodeValue = (value: Value): Buffer => {
  switch (value.type) {
    case "string":
      return lengthPrefixed(Buffer.from(value.value, "utf8"));
    case "varint":
      return varint(value.value);
    case "double": {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleLE(value.value, 0);
      return bytes;
    }
    case "bytes":
      return Buffer.from(value.value, "base64");
  }
};

/** An instance's files, decoded: key → value, keys sorted. */
export const readMmkv = (data: Buffer, meta?: Buffer | null): Store => {
  const entries = readEntries(data, meta);
  return Object.fromEntries([...entries.keys()].sort().map((key) => [key, decodeValue(entries.get(key)!)]));
};

/** The data and meta files for `store`, keys in order. `templateMeta` (the device's) keeps its version, IV and flags. */
export const writeMmkv = (store: Store, templateMeta?: Buffer | null): { data: Buffer; meta: Buffer } => {
  const items = Object.keys(store)
    .sort()
    .map((key) => Buffer.concat([lengthPrefixed(Buffer.from(key, "utf8")), lengthPrefixed(encodeValue(store[key]))]));
  const body = Buffer.concat([varint(ITEM_SIZE_HOLDER), ...items]);
  const data = Buffer.alloc(Math.ceil((body.length + 4) / PAGE) * PAGE);
  body.copy(data, 4);
  const crc = crc32(body) >>> 0;
  const meta = Buffer.alloc(Math.max(META.size, templateMeta?.length ?? 0));
  if (templateMeta) templateMeta.copy(meta);
  else meta.writeUInt32LE(VERSION_FLAG, META.version);
  meta.writeUInt32LE(crc, META.crc);
  meta.writeUInt32LE((meta.readUInt32LE(META.sequence) + 1) >>> 0, META.sequence);
  meta.writeUInt32LE(body.length, META.actualSize);
  meta.writeUInt32LE(body.length, META.lastActualSize);
  meta.writeUInt32LE(crc, META.lastCrc);
  return { data, meta };
};
