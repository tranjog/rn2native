// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { prune, pruneCandidates, stampedAt } from "./prune.ts";

test("stamped names give their time; other names give none", () => {
  assert.equal(stampedAt("20261114T170246Z-launch")?.toISOString(), "2026-11-14T17:02:46.000Z");
  assert.equal(stampedAt("flows"), null);
});

test("prune lists old stamped evidence, and keeps references, tracked files and what's named", () => {
  const root = mkdtempSync(join(tmpdir(), "prune-"));
  const put = (path: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "x");
  };
  put("evidence/agent/20261101T000000Z-port-review/out.txt");
  put("evidence/agent/20261119T000000Z-port-review/out.txt");
  put("evidence/devices/sim/flows/20261101T000000Z-launch/video.mp4");
  put("evidence/devices/sim/20261101T000000Z-logs.txt");
  put("evidence/rn-reference/ios/20261101T000000Z-old/run.json");
  put("evidence/ci/20261101T000000Z-abc1234/log.txt");
  put("evidence/f/cp/ios/20261101T000000Z-tracked/summary.md");
  const cutoff = new Date("2026-11-06T00:00:00Z");
  const found = pruneCandidates(root, cutoff, ["evidence/f/cp/ios/20261101T000000Z-tracked/summary.md"], "see evidence/ci/20261101T000000Z-abc1234");
  assert.deepEqual(
    found.map((c) => c.path),
    ["evidence/agent/20261101T000000Z-port-review", "evidence/devices/sim/20261101T000000Z-logs.txt", "evidence/devices/sim/flows/20261101T000000Z-launch"],
  );
});

test("prune deletes only for the owner at a terminal", () => {
  assert.throws(() => prune(["--apply"], false), /owner runs it at a terminal/);
  assert.throws(() => prune(["--older-than", "0"], false), /rn2native evidence prune/);
});
