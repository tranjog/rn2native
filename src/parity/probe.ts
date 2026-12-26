// The parity probe: what an E2E build of the RN app or the native app records for the runner, and
// what the runner sets before a flow (docs/parity-probe.md). Each app keeps its records in one place:
//
//   { "kind": "store", "store": "<name>" }  a store of the app's RN storage (rn_storage): an MMKV
//                                           instance, or an AsyncStorage store whose keys carry
//                                           the prefix "<name>:"
//   { "kind": "files", "dir": "<dir>" }     files in the app's sandbox, under <dir>
//
// .rn2native/config.json "parity.probe": { "rn": <place>, "native": <place> }. Defaults: RN keeps
// them in its storage as "rn2native-probe", and native as files, so the native app needs no RN
// storage library for them.
//
// Records, by key (a file name for "files"):
//   state.json            the app's state now (JSON), which the comparator reads
//   network-trace.jsonl   one line per request (data-layer.md); graphql-trace.jsonl is read too
//   persisted.json        native only: what the journey stored (rn2native-parity-persisted/1)
// Control, written by the runner when it seeds a flow (every earlier record is cleared then):
//   config.clock          the ISO time the app's clock starts at on every launch
//   config.mocks          response mocks (JSON), see docs/parity-probe.md

import { existsSync, readFileSync } from "node:fs";

import { configFile } from "../home.ts";
import { locate, readStore, storageSettings, writeStore, type StorageSettings } from "../storage/index.ts";
import { type Store, strings } from "../storage/kv.ts";
import type { Sandbox } from "../storage/sandbox.ts";
import { TRACE_FILES } from "./network.ts";

export type ProbePlace = { kind: "store"; store: string } | { kind: "files"; dir: string };
export type ProbeSettings = { rn: ProbePlace; native: ProbePlace };

export const PROBE_KEYS = { state: "state.json", persisted: "persisted.json", clock: "config.clock", mocks: "config.mocks" } as const;

const FILES_DIR = { ios: "Documents/rn2native-probe", android: "files/rn2native-probe" } as const;

const place = (raw: unknown, fallback: ProbePlace, where: string): ProbePlace => {
  if (raw === undefined) return fallback;
  const value = raw as Partial<{ kind: string; store: string; dir: string }>;
  if (value.kind === "store" && typeof value.store === "string" && value.store) return { kind: "store", store: value.store };
  if (value.kind === "files" && typeof value.dir === "string" && value.dir) return { kind: "files", dir: value.dir.replace(/\/+$/, "") };
  throw new Error(`${where} must be { "kind": "store", "store": "<name>" } or { "kind": "files", "dir": "<dir>" }`);
};

export const probeSettings = (path = configFile("config.json")): ProbeSettings => {
  const raw = existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as { parity?: { probe?: Record<string, unknown> } }).parity?.probe ?? {}) : {};
  return {
    rn: place(raw.rn, { kind: "store", store: "rn2native-probe" }, "parity.probe.rn"),
    native: place(raw.native, { kind: "files", dir: "" }, "parity.probe.native"),
  };
};

/** Where files go on this platform: the configured dir, or the default one. */
const filesDir = (probe: Extract<ProbePlace, { kind: "files" }>, platform: "ios" | "android") => probe.dir || FILES_DIR[platform];

/** The store holding the records, and the prefix their keys carry in it. */
const storeOf = (probe: Extract<ProbePlace, { kind: "store" }>, settings: StorageSettings) =>
  settings.kind === "mmkv" ? { name: probe.store, prefix: "" } : { name: "default", prefix: `${probe.store}:` };

/** Every record the probe holds, by key, as text. Empty when the app has none. */
export const readProbe = (sandbox: Sandbox, probe: ProbePlace, settings: () => StorageSettings = storageSettings): Record<string, string> => {
  if (probe.kind === "files") {
    const dir = filesDir(probe, sandbox.platform);
    const keys = [PROBE_KEYS.state, PROBE_KEYS.persisted, ...TRACE_FILES];
    return Object.fromEntries(keys.flatMap((key) => {
      const data = sandbox.read(`${dir}/${key}`);
      return data ? [[key, data.toString("utf8")]] : [];
    }));
  }
  const storage = settings();
  const { name, prefix } = storeOf(probe, storage);
  const store = readStore(sandbox, locate(storage, sandbox.platform, name)) ?? {};
  return Object.fromEntries(
    Object.entries(store).flatMap(([key, value]) =>
      key.startsWith(prefix) && value.type === "string" ? [[key.slice(prefix.length), value.value]] : [],
    ),
  );
};

/**
 * Clears the probe's records and sets what the app reads on launch. Stop the app first. For a
 * store, its other keys stay: an AsyncStorage probe shares the app's default store.
 */
export const resetProbe = (
  sandbox: Sandbox,
  probe: ProbePlace,
  control: { clock?: string; mocks?: unknown },
  settings: () => StorageSettings = storageSettings,
) => {
  const values: Record<string, string> = {
    ...(control.clock && { [PROBE_KEYS.clock]: control.clock }),
    ...(control.mocks !== undefined && { [PROBE_KEYS.mocks]: JSON.stringify(control.mocks) }),
  };
  if (probe.kind === "files") {
    const dir = filesDir(probe, sandbox.platform);
    for (const key of [PROBE_KEYS.state, PROBE_KEYS.persisted, PROBE_KEYS.clock, PROBE_KEYS.mocks, ...TRACE_FILES]) sandbox.remove(`${dir}/${key}`);
    for (const [key, value] of Object.entries(values)) sandbox.write(`${dir}/${key}`, Buffer.from(value, "utf8"));
    return;
  }
  const storage = settings();
  const { name, prefix } = storeOf(probe, storage);
  const location = locate(storage, sandbox.platform, name);
  if (!prefix) {
    // Its own MMKV instance: rewritten whole.
    writeStore(sandbox, location, strings(values), false);
    return;
  }
  const current = readStore(sandbox, location) ?? {};
  const kept: Store = Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(prefix)));
  const prefixed = Object.fromEntries(Object.entries(values).map(([key, value]) => [`${prefix}${key}`, value]));
  writeStore(sandbox, location, { ...kept, ...strings(prefixed) }, false);
};

/** The trace lines a probe holds: network-trace.jsonl, else graphql-trace.jsonl, each line re-serialized. */
export const probeTrace = (records: Record<string, string>): string[] => {
  const text = TRACE_FILES.map((file) => records[file]).find((value) => value !== undefined) ?? "";
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.stringify(JSON.parse(line)));
};
