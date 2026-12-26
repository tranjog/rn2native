// Seeds a fixture into the app's RN storage and resets the probe (docs/parity-probe.md): what a flow
// starts from. Nothing in the app is involved; it reads the files on its next launch.
//
// A fixture is an rn2native-storage/1 dump (`rn2native storage dump`), or an older single-store
// MMKV fixture, { "format": "…-legacy-state/1", "mmkv": { key: value } }, read as the default
// instance. With `merge`, the device keeps its other keys.
//
// Fixtures hold placeholders for session secrets. .rn2native/config.json
// "parity.fixtures.keep_from_device" maps each such key to its placeholder: where the fixture has
// the placeholder, the device's own value is kept, so sign in first; with no value on the device, the
// key is left out. The prepare-fixture hook (docs/hooks.md) then gets the last word, e.g. to clear
// caches that would hide the seeded data.

import { existsSync, readFileSync } from "node:fs";

import { configFile } from "../home.ts";
import { runHook } from "../hooks.ts";
import { dumpStorage, locate, storageSettings, type StorageSettings, StorageUnset, writeStore } from "../storage/index.ts";
import type { Store, StorageDump } from "../storage/kv.ts";
import type { Sandbox } from "../storage/sandbox.ts";
import { type ProbePlace, probeSettings, resetProbe } from "./probe.ts";

export type Mocks = { access?: unknown; backup?: "empty"; hold?: string[]; empty?: string[]; fail?: string[] };
export type Control = { clock?: string; mocks?: Mocks };

// A GraphQL operation or a named endpoint (shared/api/endpoints.json), or an unnamed one, "GET /users/:id".
const OPERATION = /^([A-Za-z][A-Za-z0-9_.-]*|(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE) \/[^\s,]*)$/;

/** Mocks from the runner's options; throws on a malformed one. `access` is a JSON object, or a bare word the app interprets. */
export const parseMocks = (options: { access?: string; backup?: string; hold?: string[]; empty?: string[]; fail?: string[] }): Mocks | undefined => {
  const mocks: Mocks = {};
  if (options.access !== undefined) {
    const text = options.access.trim();
    mocks.access = text.startsWith("{") ? JSON.parse(text) : text;
    if (typeof mocks.access === "string" && !/^[A-Za-z0-9_-]+$/.test(mocks.access)) throw new Error(`--access ${text}: a word or a JSON object`);
  }
  if (options.backup !== undefined) {
    if (options.backup !== "empty") throw new Error(`--backup takes "empty", not ${options.backup}`);
    mocks.backup = "empty";
  }
  for (const field of ["hold", "empty", "fail"] as const) {
    const names = options[field];
    if (!names?.length) continue;
    const bad = names.filter((name) => !OPERATION.test(name));
    if (bad.length) throw new Error(`${field}: ${bad.join(", ")} isn't an operation or endpoint name`);
    mocks[field] = names;
  }
  return Object.keys(mocks).length ? mocks : undefined;
};

/** A fixture as a storage dump. */
export const fixtureDump = (fixture: unknown, settings: StorageSettings): StorageDump => {
  const value = fixture as Partial<StorageDump> & { format?: string; mmkv?: Store };
  if (value.schema === "rn2native-storage/1" && value.stores) return value as StorageDump;
  if (typeof value.format === "string" && /-legacy-state\/1$/.test(value.format) && value.mmkv) {
    const name = settings.kind === "mmkv" ? (settings.mmkv?.instances?.[0] ?? "mmkv.default") : "default";
    return { schema: "rn2native-storage/1", kind: "mmkv", stores: { [name]: value.mmkv } };
  }
  throw new StorageUnset("the fixture isn't an rn2native-storage/1 dump or a legacy MMKV fixture");
};

export const keepFromDevice = (path = configFile("config.json")): Record<string, string> =>
  existsSync(path)
    ? ((JSON.parse(readFileSync(path, "utf8")) as { parity?: { fixtures?: { keep_from_device?: Record<string, string> } } }).parity?.fixtures?.keep_from_device ?? {})
    : {};

/**
 * The stores to write: the fixture's keys over the device's (with `merge`), each placeholder
 * resolved to the device's value. `kept` and `dropped` name the placeholder keys.
 */
export const mergeFixture = (fixture: StorageDump, device: StorageDump, merge: boolean, placeholders: Record<string, string>) => {
  const kept: string[] = [];
  const dropped: string[] = [];
  const stores: Record<string, Store> = {};
  for (const [name, store] of Object.entries(fixture.stores)) {
    const current = device.stores[name] ?? {};
    const out: Store = merge ? { ...current } : {};
    for (const [key, value] of Object.entries(store)) {
      const placeholder = placeholders[key];
      if (placeholder === undefined || value.type !== "string" || value.value !== placeholder) {
        out[key] = value;
      } else if (current[key]?.type === "string" && current[key].value) {
        out[key] = current[key];
        kept.push(key);
      } else {
        delete out[key];
        dropped.push(key);
      }
    }
    stores[name] = out;
  }
  return { stores, kept, dropped };
};

export type Seeded = { stores: string[]; kept: string[]; dropped: string[]; prepared: boolean };

/** Seeds `fixture` (or only resets the probe, when it is null) and writes the control keys. Stops the app first. */
export const seedDevice = (
  sandbox: Sandbox,
  fixture: unknown,
  options: { merge: boolean; control: Control },
  settings: () => StorageSettings = storageSettings,
): Seeded => {
  sandbox.stop();
  const seeded: Seeded = { stores: [], kept: [], dropped: [], prepared: false };
  if (fixture !== null) {
    const storage = settings();
    const dump = fixtureDump(fixture, storage);
    if (dump.kind !== storage.kind) throw new StorageUnset(`the fixture holds ${dump.kind} stores, but the app uses ${storage.kind}`);
    const device = dumpStorage(sandbox, storage);
    const merged = mergeFixture(dump, device, options.merge, keepFromDevice());
    const prepared = runHook<{ stores: Record<string, Store> }>("prepare-fixture", {
      platform: sandbox.platform,
      merge: options.merge,
      fixture: dump,
      device,
      seed: { schema: "rn2native-storage/1", kind: storage.kind, stores: merged.stores },
    });
    const stores = prepared?.stores ?? merged.stores;
    for (const [name, store] of Object.entries(stores)) writeStore(sandbox, locate(storage, sandbox.platform, name), store, false);
    Object.assign(seeded, { stores: Object.keys(stores), kept: merged.kept, dropped: merged.dropped, prepared: prepared !== null });
  }
  // Either app may be installed, so both places are reset; once when they're the same.
  const { rn, native } = probeSettings();
  const places: ProbePlace[] = JSON.stringify(rn) === JSON.stringify(native) ? [rn] : [rn, native];
  for (const place of places) resetProbe(sandbox, place, options.control, settings);
  return seeded;
};

/**
 * Storage after a journey, safe to keep: each keep_from_device key holds its placeholder again
 * (the session's secrets never leave the device), then the sanitize hook (docs/hooks.md) has the
 * last word, e.g. to drop personal fields.
 */
export const sanitizeDump = (dump: StorageDump, placeholders = keepFromDevice()): StorageDump => {
  const stores = Object.fromEntries(
    Object.entries(dump.stores).map(([name, store]) => [
      name,
      Object.fromEntries(
        Object.entries(store).map(([key, value]) => [key, key in placeholders ? { type: "string" as const, value: placeholders[key] } : value]),
      ),
    ]),
  );
  const masked: StorageDump = { ...dump, stores };
  return runHook<StorageDump>("sanitize", masked) ?? masked;
};
