import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { HookFailed, runHook } from "../hooks.ts";
import { strings } from "../storage/kv.ts";
import { fixtureDump, mergeFixture, parseMocks } from "./seed.ts";

const dump = (stores: Record<string, Record<string, string>>) => ({
  schema: "rn2native-storage/1" as const,
  kind: "mmkv" as const,
  stores: Object.fromEntries(Object.entries(stores).map(([name, entries]) => [name, strings(entries)])),
});

test("a legacy single-store MMKV fixture reads as the default instance", () => {
  const legacy = { format: "app-legacy-state/1", mmkv: strings({ root: "{}" }) };
  assert.deepEqual(fixtureDump(legacy, { kind: "mmkv" }), dump({ "mmkv.default": { root: "{}" } }));
  assert.deepEqual(fixtureDump(dump({ a: {} }), { kind: "mmkv" }), dump({ a: {} }));
  assert.throws(() => fixtureDump({ format: "other/1" }, { kind: "mmkv" }), /isn't an rn2native-storage\/1 dump/);
});

test("a merge keeps the device's other keys; a placeholder keeps the device's value, or drops the key", () => {
  const fixture = dump({ "mmkv.default": { progress: "seeded", token: "<redacted>", email: "<email>" } });
  const device = dump({ "mmkv.default": { progress: "old", token: "real-token", other: "kept" } });
  const placeholders = { token: "<redacted>", email: "<email>" };
  assert.deepEqual(mergeFixture(fixture, device, true, placeholders), {
    stores: { "mmkv.default": strings({ progress: "seeded", token: "real-token", other: "kept" }) },
    kept: ["token"],
    dropped: ["email"],
  });
  assert.deepEqual(mergeFixture(fixture, device, false, {}).stores["mmkv.default"], strings({ progress: "seeded", token: "<redacted>", email: "<email>" }));
});

test("mocks are checked before they reach the app", () => {
  assert.equal(parseMocks({}), undefined);
  assert.deepEqual(parseMocks({ access: '{"level":"premium"}', hold: ["GET /users/:id"] }), { access: { level: "premium" }, hold: ["GET /users/:id"] });
  assert.throws(() => parseMocks({ fail: ["bad name"] }), /isn't an operation or endpoint name/);
  assert.throws(() => parseMocks({ access: "a b" }), /a word or a JSON object/);
});

test("a hook gets JSON on stdin and answers on stdout; a missing hook is null", () => {
  const root = mkdtempSync(join(tmpdir(), "hooks-"));
  assert.equal(runHook("sanitize", {}, { root }), null);
  mkdirSync(join(root, ".rn2native/hooks"), { recursive: true });
  const hook = join(root, ".rn2native/hooks/sanitize");
  writeFileSync(hook, `#!/usr/bin/env node\nlet s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({got:JSON.parse(s).n+1})));\n`);
  assert.throws(() => runHook("sanitize", {}, { root }), /isn't executable/);
  chmodSync(hook, 0o755);
  assert.deepEqual(runHook("sanitize", { n: 1 }, { root }), { got: 2 });
  writeFileSync(hook, "#!/bin/sh\necho 'no token here' >&2\nexit 3\n");
  assert.throws(() => runHook("sanitize", {}, { root }), (error: unknown) => error instanceof HookFailed && /exited 3: no token here/.test(error.message));
});
