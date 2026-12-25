// @react-native-async-storage/async-storage on disk, read and written without the library.
// Formats checked against the published sources of 2.2 and 3.2.
//
// iOS, default export (v1–v3): `Library/Application Support/<bundle id>/RCTAsyncLocalStorage_V1/`.
//   `manifest.json` maps key → value. A value longer than 1024 UTF-16 units is stored in a file
//   named by the lowercase hex MD5 of its key, and the manifest holds null for it.
// Android, default export:
//   v1/v2: SQLite `databases/RKStorage`, table `catalystLocalStorage (key TEXT PRIMARY KEY, value TEXT NOT NULL)`.
//   v2 with next storage, and v3 (which moves RKStorage into it on first use): Room
//   `databases/AsyncStorage`, table `Storage (key TEXT NOT NULL PRIMARY KEY, value TEXT)`.
// v3 `createAsyncStorage(name)`, both platforms: SQLite `async-storage/databases/<name>/<name>.sqlite`
//   under Application Support (iOS) or the files dir (Android). Its table isn't published, so it is
//   found by its columns: the one user table with `key` and `value`.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** RCTInlineValueThreshold: longer values go to their own file. */
export const INLINE_LIMIT = 1024;

/** The overflow file a long value goes to: RCTMD5Hash(key). */
export const overflowName = (key: string) => createHash("md5").update(key, "utf8").digest("hex");

/** iOS: the manifest and its overflow files (name → text), as entries. */
export const readManifest = (manifest: string, overflow: (name: string) => string | null): Record<string, string> => {
  const raw = JSON.parse(manifest) as Record<string, string | null>;
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key] ?? overflow(overflowName(key));
    if (value !== null) out[key] = value;
  }
  return out;
};

/** iOS: the manifest and overflow files for `entries`. */
export const writeManifest = (entries: Record<string, string>): { manifest: string; overflow: Record<string, string> } => {
  const manifest: Record<string, string | null> = {};
  const overflow: Record<string, string> = {};
  for (const key of Object.keys(entries).sort()) {
    if (entries[key].length > INLINE_LIMIT) {
      manifest[key] = null;
      overflow[overflowName(key)] = entries[key];
    } else manifest[key] = entries[key];
  }
  return { manifest: JSON.stringify(manifest), overflow };
};

const ROOM_TABLES = new Set(["android_metadata", "room_master_table", "sqlite_sequence"]);

/** The table holding the entries: `prefer` when present, else the one user table with key and value columns. */
export const entryTable = (db: DatabaseSync, prefer?: string): string => {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map((row) => row.name)
    .filter((name) => !ROOM_TABLES.has(name) && !name.startsWith("sqlite_"));
  if (prefer && tables.includes(prefer)) return prefer;
  const keyed = tables.filter((name) => {
    const columns = (db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all() as { name: string }[]).map((c) => c.name);
    return columns.includes("key") && columns.includes("value");
  });
  if (keyed.length !== 1) throw new Error(`expected one key/value table, found ${keyed.length ? keyed.join(", ") : "none"} (of ${tables.join(", ") || "no tables"})`);
  return keyed[0];
};

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** SQLite: the entries of the database at `path` (its -wal beside it is applied). */
export const readDatabase = (path: string, prefer?: string): Record<string, string> => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = entryTable(db, prefer);
    const rows = db.prepare(`SELECT key, value FROM ${quoted(table)} ORDER BY key`).all() as { key: string; value: string | null }[];
    return Object.fromEntries(rows.filter((row) => row.value !== null).map((row) => [row.key, row.value as string]));
  } finally {
    db.close();
  }
};

/**
 * SQLite: writes `entries` into the database at `path` (all of them, or merged over what's there),
 * then folds the WAL into the file, so the file alone holds everything. Creates RKStorage's table
 * when `create` names it and the database is new; a Room database must exist (the app made it).
 */
export const writeDatabase = (path: string, entries: Record<string, string>, options: { merge: boolean; prefer?: string; create?: string }) => {
  const db = new DatabaseSync(path);
  try {
    if (options.create) db.exec(`CREATE TABLE IF NOT EXISTS ${quoted(options.create)} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const table = entryTable(db, options.prefer);
    db.exec("BEGIN");
    if (!options.merge) db.exec(`DELETE FROM ${quoted(table)}`);
    const insert = db.prepare(`INSERT OR REPLACE INTO ${quoted(table)} (key, value) VALUES (?, ?)`);
    for (const [key, value] of Object.entries(entries)) insert.run(key, value);
    db.exec("COMMIT");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
};
