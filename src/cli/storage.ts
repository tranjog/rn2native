// rn2native storage: the RN app's key-value store (MMKV or AsyncStorage) on a device.
//
//   rn2native storage detect
//   rn2native storage dump --device <id> --out <file.json>
//   rn2native storage seed <fixture.json> --device <id> [--merge]
//
// A dump holds what the app stored, session tokens included: keep it out of the repository, and
// sanitize it before it becomes a fixture. Results name stores and count keys; they never print values.

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { type StorageDump } from "../storage/kv.ts";
import { StorageUnset, dumpStorage, seedStorage, storageSettings } from "../storage/index.ts";
import { type Sandbox, androidSandbox, iosSandbox } from "../storage/sandbox.ts";
import { platformOf, toolId } from "./device.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs } from "./util.ts";

const USAGE = "rn2native storage detect | dump --device <id> --out <file.json> | seed <fixture.json> --device <id> [--merge]";

const sandboxFor = (device: string): Sandbox => (platformOf(device) === "ios" ? iosSandbox(toolId(device)) : androidSandbox(toolId(device)));

const counts = (dump: StorageDump) => Object.fromEntries(Object.entries(dump.stores).map(([name, store]) => [name, Object.keys(store).length]));

const blocked = (error: unknown): never => {
  if (error instanceof StorageUnset) throw new Stop("BLOCKED", { id: "storage-unset", message: error.message });
  throw error;
};

export const storage = (args: string[]): Result => {
  const [sub, ...rest] = args;
  try {
    if (sub === "detect" && rest.length === 0) return result("storage detect", "PASS", [], { settings: storageSettings() });
    if (sub === "dump") {
      const { options } = parseArgs(rest, ["device", "out"]);
      if (!options.device || !options.out) throw new UsageError(USAGE);
      const dump = dumpStorage(sandboxFor(options.device));
      writeFileSync(resolve(options.out), `${JSON.stringify(dump, null, 2)}\n`, { mode: 0o600 });
      return result("storage dump", "PASS", [], { device: options.device, kind: dump.kind, keys: counts(dump), out: options.out });
    }
    if (sub === "seed") {
      const { options, flags, positional } = parseArgs(rest, ["device"], ["merge"]);
      if (!options.device || positional.length !== 1) throw new UsageError(USAGE);
      const fixture = JSON.parse(readFileSync(resolve(positional[0]), "utf8")) as StorageDump;
      if (fixture.schema !== "rn2native-storage/1") throw new Stop("INVALID", { id: "fixture-schema", message: `${positional[0]} isn't an rn2native-storage/1 dump` });
      const stores = seedStorage(sandboxFor(options.device), fixture, { merge: flags.has("merge") });
      return result("storage seed", "PASS", [], { device: options.device, kind: fixture.kind, stores, keys: counts(fixture), merge: flags.has("merge") });
    }
  } catch (error) {
    blocked(error);
  }
  throw new UsageError(USAGE);
};
