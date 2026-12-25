import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { locate, readStore, type StorageSettings, writeStore } from "../storage/index.ts";
import { strings } from "../storage/kv.ts";
import type { Sandbox } from "../storage/sandbox.ts";
import { probeSettings, probeTrace, readProbe, resetProbe } from "./probe.ts";

const memory = (platform: "ios" | "android"): Sandbox & { files: Record<string, Buffer> } => {
  const files: Record<string, Buffer> = {};
  return {
    platform,
    files,
    read: (path) => files[path] ?? null,
    write: (path, bytes) => {
      files[path] = Buffer.from(bytes);
    },
    remove: (path) => {
      delete files[path];
    },
    stop: () => {},
  };
};

const MMKV: StorageSettings = { kind: "mmkv" };
const ASYNC: StorageSettings = { kind: "async-storage" };

test("by default RN keeps the probe in its storage and native in files", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  writeFileSync(join(dir, "config.json"), "{}");
  assert.deepEqual(probeSettings(join(dir, "config.json")), { rn: { kind: "store", store: "rn2native-probe" }, native: { kind: "files", dir: "" } });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ parity: { probe: { native: { kind: "store", store: "app-probe" } } } }));
  assert.deepEqual(probeSettings(join(dir, "config.json")).native, { kind: "store", store: "app-probe" });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ parity: { probe: { rn: { kind: "disk" } } } }));
  assert.throws(() => probeSettings(join(dir, "config.json")), /parity\.probe\.rn must be/);
});

test("an MMKV probe is its own instance: reset rewrites it with only the control keys", () => {
  const sandbox = memory("ios");
  const probe = { kind: "store", store: "rn2native-probe" } as const;
  writeStore(sandbox, locate(MMKV, "ios", "rn2native-probe"), strings({ "state.json": "{}", "network-trace.jsonl": "{}\n" }), false);
  resetProbe(sandbox, probe, { clock: "2026-11-07T08:00:00Z", mocks: { hold: ["Flow"] } }, () => MMKV);
  assert.deepEqual(readProbe(sandbox, probe, () => MMKV), { "config.clock": "2026-11-07T08:00:00Z", "config.mocks": '{"hold":["Flow"]}' });
});

test("an AsyncStorage probe is the prefixed keys of the default store; the app's own keys stay", () => {
  const sandbox = memory("ios");
  const probe = { kind: "store", store: "probe" } as const;
  const location = locate(ASYNC, "ios", "default");
  writeStore(sandbox, location, strings({ session: "token", "probe:state.json": '{"route":"home"}' }), false);
  assert.deepEqual(readProbe(sandbox, probe, () => ASYNC), { "state.json": '{"route":"home"}' });
  resetProbe(sandbox, probe, { clock: "2026-11-07T08:00:00Z" }, () => ASYNC);
  assert.deepEqual(readStore(sandbox, location), strings({ session: "token", "probe:config.clock": "2026-11-07T08:00:00Z" }));
});

test("a files probe lives in the sandbox; reset removes the records and writes the control files", () => {
  const sandbox = memory("android");
  const probe = { kind: "files", dir: "" } as const;
  sandbox.write("files/rn2native-probe/state.json", Buffer.from("{}"));
  sandbox.write("files/rn2native-probe/graphql-trace.jsonl", Buffer.from('{ "a": 1 }\n\n{"b":2}\n'));
  const records = readProbe(sandbox, probe);
  assert.deepEqual(probeTrace(records), ['{"a":1}', '{"b":2}']);
  resetProbe(sandbox, probe, { mocks: { fail: ["Login"] } });
  assert.deepEqual(Object.keys(sandbox.files), ["files/rn2native-probe/config.mocks"]);
});
