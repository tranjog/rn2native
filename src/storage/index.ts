// The RN app's key-value store on a device: which library it is, and dumping and seeding it.
//
// .rn2native/config.json "rn_storage" (docs/storage.md), else detected from the RN checkout:
//   { "kind": "mmkv", "mmkv": { "instances": ["mmkv.default"] } }
//   { "kind": "async-storage", "async_storage": { "android_default": "rkstorage" | "room", "instances": ["user-1234"] } }

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rnAppDir, rnAppPath } from "../app.ts";
import { appId } from "../cli/device.ts";
import { configFile, ROOT } from "../home.ts";
import { INLINE_LIMIT, overflowName, readDatabase, readManifest, writeDatabase, writeManifest } from "./async-storage.ts";
import { type Store, type StorageDump, type StoreKind, asStrings, strings } from "./kv.ts";
import { readMmkv, writeMmkv } from "./mmkv.ts";
import type { Sandbox } from "./sandbox.ts";

export type StorageSettings = {
  kind: StoreKind;
  mmkv?: { instances?: string[]; dir?: Partial<Record<"ios" | "android", string>> };
  async_storage?: { android_default?: "rkstorage" | "room"; instances?: string[] };
};

export class StorageUnset extends Error {}

/** react-native-mmkv's default directory, relative to the sandbox. */
export const MMKV_DIR = { ios: "Documents/mmkv", android: "files/mmkv" } as const;

type PackageJson = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const major = (range: string | undefined) => (range ? Number(range.match(/\d+/)?.[0] ?? Number.NaN) : null);

/**
 * The store the RN app uses, from its package.json and android/gradle.properties: MMKV when it
 * depends on react-native-mmkv, else AsyncStorage. Android's default AsyncStorage database is Room
 * from v3 on, or with v2's next storage (AsyncStorage_useNextStorage=true), else RKStorage.
 */
export const detectStorage = (pkg: PackageJson, gradleProperties = ""): StorageSettings | null => {
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  if (deps["react-native-mmkv"]) return { kind: "mmkv", mmkv: { instances: ["mmkv.default"] } };
  const version = major(deps["@react-native-async-storage/async-storage"]);
  if (version === null) return null;
  const next = /^\s*AsyncStorage_useNextStorage\s*=\s*true\s*$/m.test(gradleProperties);
  return { kind: "async-storage", async_storage: { android_default: version >= 3 || next ? "room" : "rkstorage", instances: [] } };
};

/** config "rn_storage", else what the RN checkout (reference/rn) uses. */
export const storageSettings = (root = ROOT): StorageSettings => {
  const path = configFile("config.json");
  const configured = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { rn_storage?: StorageSettings }).rn_storage : undefined;
  if (configured) {
    if (!["mmkv", "async-storage"].includes(configured.kind)) throw new StorageUnset(`rn_storage.kind "${configured.kind}" must be mmkv or async-storage`);
    return configured;
  }
  const rn = join(root, rnAppPath(rnAppDir(join(root, ".rn2native/config.json"))));
  if (existsSync(join(rn, "package.json"))) {
    const gradle = join(rn, "android/gradle.properties");
    const detected = detectStorage(JSON.parse(readFileSync(join(rn, "package.json"), "utf8")), existsSync(gradle) ? readFileSync(gradle, "utf8") : "");
    if (detected) return detected;
  }
  throw new StorageUnset('the RN app uses neither react-native-mmkv nor AsyncStorage that rn2native can see: set "rn_storage" in .rn2native/config.json (docs/storage.md)');
};

// --- SQLite databases on a device ---------------------------------------------------------------

const SIDE_FILES = ["-wal", "-shm", "-journal"];

/** Copies a database and its side files off the device into a temp dir; the local path, or null. */
const pullDatabase = (sandbox: Sandbox, path: string): { local: string; dir: string } | null => {
  const bytes = sandbox.read(path);
  const dir = mkdtempSync(join(tmpdir(), "rn2native-db-"));
  const local = join(dir, "db.sqlite");
  if (!bytes) return { local, dir };
  writeFileSync(local, bytes);
  for (const side of SIDE_FILES) {
    const extra = sandbox.read(`${path}${side}`);
    if (extra) writeFileSync(`${local}${side}`, extra);
  }
  return { local, dir };
};

// --- Locations ----------------------------------------------------------------------------------

type Location =
  | { format: "mmkv"; data: string; meta: string }
  | { format: "manifest"; dir: string }
  | { format: "sqlite"; path: string; table?: string; create?: string };

/** Where store `name` lives in the sandbox. */
export const locate = (settings: StorageSettings, platform: "ios" | "android", name: string): Location => {
  if (settings.kind === "mmkv") {
    const dir = settings.mmkv?.dir?.[platform] ?? MMKV_DIR[platform];
    return { format: "mmkv", data: `${dir}/${name}`, meta: `${dir}/${name}.crc` };
  }
  if (name !== "default") {
    const base = platform === "ios" ? "Library/Application Support/async-storage/databases" : "files/async-storage/databases";
    return { format: "sqlite", path: `${base}/${name}/${name}.sqlite` };
  }
  if (platform === "ios") return { format: "manifest", dir: `Library/Application Support/${appId("ios")}/RCTAsyncLocalStorage_V1` };
  return settings.async_storage?.android_default === "room"
    ? { format: "sqlite", path: "databases/AsyncStorage", table: "Storage" }
    : { format: "sqlite", path: "databases/RKStorage", table: "catalystLocalStorage", create: "catalystLocalStorage" };
};

/** Every store the app keeps: MMKV instances, or AsyncStorage's default plus any v3 instances. */
export const storeNames = (settings: StorageSettings): string[] =>
  settings.kind === "mmkv" ? (settings.mmkv?.instances ?? ["mmkv.default"]) : ["default", ...(settings.async_storage?.instances ?? [])];

// --- Dump and seed ------------------------------------------------------------------------------

export const readStore = (sandbox: Sandbox, location: Location): Store | null => {
  if (location.format === "mmkv") {
    const data = sandbox.read(location.data);
    return data ? readMmkv(data, sandbox.read(location.meta)) : null;
  }
  if (location.format === "manifest") {
    const manifest = sandbox.read(`${location.dir}/manifest.json`);
    return manifest ? strings(readManifest(manifest.toString("utf8"), (file) => sandbox.read(`${location.dir}/${file}`)?.toString("utf8") ?? null)) : null;
  }
  const pulled = pullDatabase(sandbox, location.path);
  try {
    return pulled && existsSync(pulled.local) ? strings(readDatabase(pulled.local, location.table)) : null;
  } finally {
    if (pulled) rmSync(pulled.dir, { recursive: true, force: true });
  }
};

/** Writes `store` (or merges it over what's there). Stop the app first. */
export const writeStore = (sandbox: Sandbox, location: Location, store: Store, merge: boolean) => {
  if (location.format === "mmkv") {
    const meta = sandbox.read(location.meta);
    const current = merge ? (readStore(sandbox, location) ?? {}) : {};
    const files = writeMmkv({ ...current, ...store }, meta);
    sandbox.write(location.data, files.data);
    sandbox.write(location.meta, files.meta);
    return;
  }
  const entries = asStrings(store, "AsyncStorage");
  if (location.format === "manifest") {
    const before = sandbox.read(`${location.dir}/manifest.json`);
    const current = before ? (JSON.parse(before.toString("utf8")) as Record<string, string | null>) : {};
    // Overflow files of keys this write replaces or drops: stale once the manifest no longer points at them.
    for (const [key, value] of Object.entries(current)) if (value === null && (!merge || key in entries)) sandbox.remove(`${location.dir}/${overflowName(key)}`);
    const merged = merge ? { ...asStrings(readStore(sandbox, location) ?? {}, "AsyncStorage"), ...entries } : entries;
    const { manifest, overflow } = writeManifest(merged);
    for (const [file, text] of Object.entries(overflow)) sandbox.write(`${location.dir}/${file}`, Buffer.from(text, "utf8"));
    sandbox.write(`${location.dir}/manifest.json`, Buffer.from(manifest, "utf8"));
    return;
  }
  const pulled = pullDatabase(sandbox, location.path)!;
  try {
    if (!existsSync(pulled.local) && !location.create)
      throw new StorageUnset(`${location.path} doesn't exist yet: launch the app once so AsyncStorage creates it, then seed`);
    writeDatabase(pulled.local, entries, { merge, prefer: location.table, create: location.create });
    sandbox.write(location.path, readFileSync(pulled.local));
    for (const side of SIDE_FILES) sandbox.remove(`${location.path}${side}`);
  } finally {
    rmSync(pulled.dir, { recursive: true, force: true });
  }
};

export const dumpStorage = (sandbox: Sandbox, settings = storageSettings()): StorageDump => ({
  schema: "rn2native-storage/1",
  kind: settings.kind,
  stores: Object.fromEntries(
    storeNames(settings).flatMap((name) => {
      const store = readStore(sandbox, locate(settings, sandbox.platform, name));
      return store ? [[name, store]] : [];
    }),
  ),
});

/** Seeds every store in `dump` (one the settings don't list is still written, by its name). */
export const seedStorage = (sandbox: Sandbox, dump: StorageDump, options: { merge: boolean }, settings = storageSettings()) => {
  if (dump.kind !== settings.kind) throw new StorageUnset(`the fixture holds ${dump.kind} stores, but the app uses ${settings.kind}`);
  sandbox.stop();
  for (const [name, store] of Object.entries(dump.stores)) writeStore(sandbox, locate(settings, sandbox.platform, name), store, options.merge);
  return Object.keys(dump.stores);
};

export { INLINE_LIMIT };
