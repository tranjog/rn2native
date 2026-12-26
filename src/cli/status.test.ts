// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type Facts, checkpointFlow, featurePrUrl, nextAction } from "./status.ts";

const facts = (over: Partial<Facts> = {}): Facts => ({
  feature: "a.b",
  accepted: false,
  planned: "p1",
  scaffolded: "s1",
  checkpoints: [
    { name: "skeleton", platforms: ["ios", "android"], repair: false },
    { name: "fix", platforms: ["android"], repair: true },
  ],
  tested: {},
  flows: { "skeleton/ios": true, "skeleton/android": false },
  captured: {},
  committed: {},
  lastRun: null,
  pr: null,
  ...over,
});

test("steps follow the pipeline: per checkpoint iOS then Android, repairs without tests", () => {
  const { steps } = nextAction(facts());
  assert.deepEqual(
    steps.map((s) => [s.step, s.checkpoint, s.platform].filter(Boolean).join(" ")),
    ["plan", "scaffold", "tests skeleton ios", "reference skeleton ios", "port skeleton ios", "tests skeleton android", "port skeleton android", "port fix android", "pr"],
  );
});

test("the next action is the first missing fact, with who takes it and the command", () => {
  assert.equal(nextAction(facts({ planned: null })).next.command, 'rn2native agent run --skill port-plan --prompt "a.b"');
  assert.equal(nextAction(facts({ scaffolded: null })).next.input, "a.b both");
  assert.deepEqual(nextAction(facts()).next.input, "a.b skeleton ios");
  const capture = nextAction(facts({ tested: { "skeleton/ios": "t1" } })).next;
  assert.deepEqual([capture.who, capture.step], ["owner", "reference"]);
  assert.match(capture.command ?? "", /^rn2native reference capture a\.b skeleton --device/);
  const own = nextAction(facts({ tested: { "skeleton/ios": "t1" }, referenceDevices: { ios: "SIM" } })).next;
  assert.deepEqual([own.who, own.command], ["agent", "rn2native reference capture a.b skeleton --device SIM"]);
  const allDone = { tested: { "skeleton/ios": "t", "skeleton/android": "t" }, captured: { "skeleton/ios": true }, committed: { "skeleton/ios": "c", "skeleton/android": "c", "fix/android": "c" } };
  assert.equal(nextAction(facts({ ...allDone, lastRun: "a.b-fix-android-20261120T000000Z" })).next.command, "rn2native pr open a.b-fix-android-20261120T000000Z");
  assert.equal(nextAction(facts({ ...allDone, pr: "https://example.invalid/pr/1" })).next.who, "none");
  assert.equal(nextAction(facts({ ...allDone, accepted: true })).next.reason, "a.b is accepted");
});

test("an escalation's draft PR isn't the feature's PR", () => {
  assert.equal(featurePrUrl('[{"url":"https://x/pull/116","isDraft":true}]'), null);
  assert.equal(featurePrUrl('[{"url":"https://x/pull/116","isDraft":true},{"url":"https://x/pull/140","isDraft":false}]'), "https://x/pull/140");
  assert.equal(featurePrUrl(""), null);
});

test("a scope whose lock didn't list the checkpoint's flow still has it when the file exists", () => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-status-"));
  const path = "shared/e2e/checkpoints/f.x/skeleton.yaml";
  assert.equal(checkpointFlow(root, "f.x", "skeleton", { flow: null }), null);
  mkdirSync(join(root, "shared/e2e/checkpoints/f.x"), { recursive: true });
  writeFileSync(join(root, path), "appId: x\n");
  assert.equal(checkpointFlow(root, "f.x", "skeleton", { flow: null }), path);
  assert.equal(checkpointFlow(root, "f.x", "skeleton", { flow: "shared/e2e/flows/other.yaml" }), "shared/e2e/flows/other.yaml");
  assert.equal(checkpointFlow(root, "f.x", "skeleton", undefined), null);
});

test("an accepted feature runs a repair checkpoint added after its PR opened, then pushes it", () => {
  const done = { tested: { "skeleton/ios": "t", "skeleton/android": "t" }, captured: { "skeleton/ios": true }, committed: { "skeleton/ios": "c", "skeleton/android": "c", "fix/android": "c" } };
  // Accepted and pushed: nothing left.
  assert.equal(nextAction(facts({ ...done, accepted: true, pr: "https://x/pull/1" })).next.who, "none");
  // A repair checkpoint `rn2native pr feedback` added once the PR opened (accepted on the branch) runs.
  const repair = nextAction(facts({ ...done, accepted: true, pr: "https://x/pull/1", committed: { "skeleton/ios": "c", "skeleton/android": "c" } })).next;
  assert.deepEqual([repair.step, repair.input], ["port", "a.b fix android"]);
  // Committed but not pushed: the PR step runs again, to push it to the open PR.
  const push = nextAction(facts({ ...done, accepted: true, pr: "https://x/pull/1", unpushed: true, lastRun: "a.b-fix-android-20261205T000000Z" })).next;
  assert.equal(push.command, "rn2native pr open a.b-fix-android-20261205T000000Z");
  // An accepted feature without a plan in reach (merged, worktree gone) never starts planning.
  assert.equal(nextAction(facts({ accepted: true, planned: null })).next.reason, "a.b is accepted");
});
