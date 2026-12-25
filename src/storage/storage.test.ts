import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { INLINE_LIMIT, overflowName, readDatabase } from "./async-storage.ts";
import { StorageUnset, type StorageSettings, detectStorage, dumpStorage, locate, seedStorage } from "./index.ts";
import { type StorageDump, strings } from "./kv.ts";
import { readMmkv, writeMmkv } from "./mmkv.ts";
import { parseRead, type Sandbox } from "./sandbox.ts";

/** A sandbox in memory: path → bytes. */
const memory = (platform: "ios" | "android", files: Record<string, Buffer> = {}) => {
  const stopped: number[] = [];
  const sandbox: Sandbox & { files: Record<string, Buffer>; stopped: number[] } = {
    platform,
    files,
    stopped,
    read: (path) => files[path] ?? null,
    write: (path, bytes) => {
      files[path] = Buffer.from(bytes);
    },
    remove: (path) => {
      delete files[path];
    },
    stop: () => stopped.push(1),
  };
  return sandbox;
};

const dump = (kind: StorageDump["kind"], stores: StorageDump["stores"]): StorageDump => ({ schema: "rn2native-storage/1", kind, stores });

test("MMKV: written files read back, every value type, and a merge keeps the other keys", () => {
  const store = {
    session: { type: "string", value: "tok" },
    count: { type: "varint", value: 300 },
    ratio: { type: "double", value: 0.25 },
    blob: { type: "bytes", value: Buffer.from([0xff, 0x00, 0x10]).toString("base64") },
  } as const;
  const { data, meta } = writeMmkv(store);
  assert.equal(data.length % (16 * 1024), 0, "page-sized");
  assert.deepEqual(readMmkv(data, meta), Object.fromEntries(Object.entries(store).sort()));

  const settings: StorageSettings = { kind: "mmkv", mmkv: { instances: ["mmkv.default", "probe"] } };
  for (const platform of ["ios", "android"] as const) {
    const sandbox = memory(platform);
    seedStorage(sandbox, dump("mmkv", { "mmkv.default": strings({ a: "1", b: "2" }) }), { merge: false }, settings);
    seedStorage(sandbox, dump("mmkv", { "mmkv.default": strings({ b: "3" }) }), { merge: true }, settings);
    assert.deepEqual(dumpStorage(sandbox, settings), dump("mmkv", { "mmkv.default": strings({ a: "1", b: "3" }) }), "an absent instance is left out");
    assert.ok(sandbox.files[`${platform === "ios" ? "Documents" : "files"}/mmkv/mmkv.default.crc`]);
    assert.equal(sandbox.stopped.length, 2, "the app is stopped before each seed");
  }
});

test("AsyncStorage on iOS: a manifest, long values in files named by the key's MD5, stale ones removed", () => {
  const settings: StorageSettings = { kind: "async-storage" };
  const sandbox = memory("ios");
  const long = "x".repeat(INLINE_LIMIT + 1);
  seedStorage(sandbox, dump("async-storage", { default: strings({ short: "s", long }) }), { merge: false }, settings);
  const dir = (locate(settings, "ios", "default") as { dir: string }).dir;
  assert.match(dir, /^Library\/Application Support\/com\.example\.myapp\/RCTAsyncLocalStorage_V1$/);
  assert.deepEqual(JSON.parse(sandbox.files[`${dir}/manifest.json`].toString()), { long: null, short: "s" });
  assert.equal(sandbox.files[`${dir}/${overflowName("long")}`].toString(), long);
  assert.equal(overflowName("long"), "0f5264038205edfb1ac05fbb0e8c5e94", "RCTMD5Hash: lowercase hex");
  assert.deepEqual(dumpStorage(sandbox, settings).stores.default, strings({ long, short: "s" }));

  seedStorage(sandbox, dump("async-storage", { default: strings({ long: "now short" }) }), { merge: true }, settings);
  assert.equal(sandbox.files[`${dir}/${overflowName("long")}`], undefined, "the replaced value's file is gone");
  assert.deepEqual(dumpStorage(sandbox, settings).stores.default, strings({ long: "now short", short: "s" }));
  seedStorage(sandbox, dump("async-storage", { default: strings({ only: "1" }) }), { merge: false }, settings);
  assert.deepEqual(dumpStorage(sandbox, settings).stores.default, strings({ only: "1" }));
});

test("AsyncStorage on Android: RKStorage is created when new, written whole, and leaves no WAL behind", () => {
  const settings: StorageSettings = { kind: "async-storage", async_storage: { android_default: "rkstorage" } };
  const sandbox = memory("android", { "databases/RKStorage-wal": Buffer.from("stale") });
  seedStorage(sandbox, dump("async-storage", { default: strings({ a: "1", b: "2" }) }), { merge: false }, settings);
  assert.equal(sandbox.files["databases/RKStorage-wal"], undefined);
  seedStorage(sandbox, dump("async-storage", { default: strings({ b: "3" }) }), { merge: true }, settings);
  assert.deepEqual(dumpStorage(sandbox, settings).stores.default, strings({ a: "1", b: "3" }));
  const local = join(mkdtempSync(join(tmpdir(), "rk-")), "RKStorage");
  writeFileSync(local, sandbox.files["databases/RKStorage"]);
  assert.deepEqual(readDatabase(local, "catalystLocalStorage"), { a: "1", b: "3" }, "the file alone holds the entries");
});

/** A database as Room leaves it: its own tables beside the entries' table. */
const roomDatabase = (table: string, rows: Record<string, string>) => {
  const path = join(mkdtempSync(join(tmpdir(), "room-")), "db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE room_master_table (id INTEGER PRIMARY KEY, identity_hash TEXT); CREATE TABLE android_metadata (locale TEXT)");
  db.exec(`CREATE TABLE "${table}" (key TEXT NOT NULL PRIMARY KEY, value TEXT)`);
  for (const [key, value] of Object.entries(rows)) db.prepare(`INSERT INTO "${table}" VALUES (?, ?)`).run(key, value);
  db.close();
  return readFileSync(path);
};

test("AsyncStorage's Room databases: the default's Storage table, and a v3 instance's table found by its columns", () => {
  const settings: StorageSettings = { kind: "async-storage", async_storage: { android_default: "room", instances: ["user-1"] } };
  const empty = memory("android");
  assert.throws(() => seedStorage(empty, dump("async-storage", { default: strings({ a: "1" }) }), { merge: true }, settings), StorageUnset, "Room's database must exist");

  const sandbox = memory("android", {
    "databases/AsyncStorage": roomDatabase("Storage", { a: "1" }),
    "files/async-storage/databases/user-1/user-1.sqlite": roomDatabase("entries_v3", { theme: "dark" }),
  });
  assert.deepEqual(dumpStorage(sandbox, settings).stores, { default: strings({ a: "1" }), "user-1": strings({ theme: "dark" }) });
  seedStorage(sandbox, dump("async-storage", { "user-1": strings({ theme: "light" }) }), { merge: true }, settings);
  assert.deepEqual(dumpStorage(sandbox, settings).stores["user-1"], strings({ theme: "light" }));
  assert.equal(locate(settings, "ios", "user-1").format, "sqlite");
  assert.deepEqual(locate(settings, "ios", "user-1"), { format: "sqlite", path: "Library/Application Support/async-storage/databases/user-1/user-1.sqlite" });
});

test("a fixture for another store kind, or a non-string AsyncStorage value, is refused", () => {
  const sandbox = memory("ios");
  assert.throws(() => seedStorage(sandbox, dump("mmkv", { "mmkv.default": strings({ a: "1" }) }), { merge: false }, { kind: "async-storage" }), /holds mmkv stores/);
  assert.throws(
    () => seedStorage(sandbox, dump("async-storage", { default: { n: { type: "varint", value: 1 } } }), { merge: false }, { kind: "async-storage" }),
    /strings only/,
  );
});

test("the store is detected from the RN app's dependencies", () => {
  assert.equal(detectStorage({ dependencies: { "react-native-mmkv": "^4.0.0", "@react-native-async-storage/async-storage": "2.2.0" } })?.kind, "mmkv");
  assert.deepEqual(detectStorage({ dependencies: { "@react-native-async-storage/async-storage": "^2.2.0" } }), { kind: "async-storage", async_storage: { android_default: "rkstorage", instances: [] } });
  assert.equal(detectStorage({ dependencies: { "@react-native-async-storage/async-storage": "~2.1.0" } }, "AsyncStorage_useNextStorage=true\n")?.async_storage?.android_default, "room");
  assert.equal(detectStorage({ dependencies: { "@react-native-async-storage/async-storage": "^3.0.0" } })?.async_storage?.android_default, "room");
  assert.equal(detectStorage({ dependencies: { react: "19" } }), null);
});

test("a run-as read tells a missing file from a failed read", () => {
  assert.equal(parseRead(Buffer.from("0"), "x"), null);
  assert.deepEqual(parseRead(Buffer.from("1abc"), "x"), Buffer.from("abc"));
  assert.throws(() => parseRead(Buffer.from("run-as: package not debuggable"), "x"), /debuggable/);
});
