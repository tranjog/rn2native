import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fileHash } from "./lock.ts";
import { type Manifest } from "./manifest.ts";
import { FLOW_HASH, capturedCurrent, checkpointAccess } from "./reference.ts";
import { type Result, Stop } from "./result.ts";
import { judgeRnCapture, otherLanes, ownsShared, testWritePaths, timedOut } from "./tests.ts";

const capture = (status: Result["status"], failures: Result["failures"] = []): Result =>
  ({ schema: "rn2native-result/1", command: "reference capture", status, failures, failures_total: failures.length, artifacts: "/ev/x-failed-1", data: { reference: "/ev/x" } }) as Result;

test("a new flow RN can't pass fails tests check; device trouble skips the check", () => {
  const failed = judgeRnCapture(capture("FAIL", [{ id: "flow-failed", message: "segment 01-Login failed: Element not found: Login_PasswordError" }]), "ios");
  assert.equal(failed.failure?.id, "flow-rn-failed");
  assert.match(failed.failure!.message, /Login_PasswordError.*\/ev\/x-failed-1/);
  assert.equal(judgeRnCapture(capture("PASS"), "ios").failure, undefined);
  assert.match(judgeRnCapture(capture("INFRA", [{ id: "driver-failed", message: "hung" }]), "ios").note, /^skipped: INFRA driver-failed/);
  assert.match(judgeRnCapture(new Stop("BLOCKED", { id: "rn-checkout-dirty", message: "dirty" }), "android").note, /^skipped: rn-checkout-dirty/);
});

test("a capture is the reference only for the flow it ran", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-capture-"));
  const flow = join(dir, "flow.yaml");
  writeFileSync(flow, "appId: x\n---\n- launchApp\n");
  const out = join(dir, "ref");
  assert.equal(capturedCurrent(out, flow), false, "nothing captured");
  mkdirSync(join(out, "a"), { recursive: true });
  writeFileSync(join(out, "a", "run.json"), "{}");
  assert.equal(capturedCurrent(out, flow), true, "a capture from before hashes were kept counts");
  assert.equal(capturedCurrent(out, flow, true), false, "but not for tests check");
  writeFileSync(join(out, FLOW_HASH), `${fileHash(flow)}\n`);
  assert.equal(capturedCurrent(out, flow, true), true);
  writeFileSync(flow, "appId: x\n---\n- launchApp\n- tapOn: {id: A}\n");
  assert.equal(capturedCurrent(out, flow), false, "the flow changed since");
});

test("beside the iOS lane, the Android lane's tests write neither the flow nor shared fixtures", () => {
  const scope = { feature: "a.b", checkpoint: "skeleton", platform: "android" as const, root: "/nowhere" };
  const both = () => true;
  assert.equal(ownsShared(scope, "android", both), false);
  // Outside a lane, or an Android-only checkpoint, or the iOS lane: the scope writes them, as before.
  assert.equal(ownsShared(scope, undefined, both), true);
  assert.equal(ownsShared(scope, "android", (p) => p === "android"), true);
  assert.equal(ownsShared({ ...scope, platform: "ios" }, "ios", both), true);

  const paths = testWritePaths(scope, false, false);
  assert.ok(!paths.some((p) => p.startsWith("shared/")), paths.join(", "));
  assert.ok(testWritePaths(scope, false, true).includes("shared/e2e/checkpoints/a.b/skeleton.yaml"));

  // The other lane's work in progress isn't this scope's write: its platform, and shared/ when the
  // other lane writes it.
  assert.equal(otherLanes("ios/Modules/Sources/Features/AB/AB.swift", "android", true, "android"), true);
  assert.equal(otherLanes("shared/e2e/checkpoints/a.b/skeleton.yaml", "android", false, "android"), true);
  assert.equal(otherLanes("shared/e2e/checkpoints/a.b/skeleton.yaml", "ios", true, "ios"), false);
  assert.equal(otherLanes("android/feature/a-b/src/test/AB.kt", "android", false, "android"), false);
  assert.equal(otherLanes("ios/Modules/Sources/Features/AB/AB.swift", "android", true, undefined), false);
});

test("a checkpoint's capture seeds the access level of the manifest state under it", () => {
  const manifest = {
    features: [
      {
        feature: "a.b",
        states: [
          { id: "a.b.shown", session: "signed-in", fixture: "none" },
          { id: "a.b.locked", session: "signed-in", access: "free", fixture: "none" },
          { id: "a.b.addon", session: "signed-in", access: "addOnOnly", fixture: "none" },
          { id: "a.b.owned", session: "signed-in", access: { bonusPackAccess: true, accessLevel: "addOnOnly", extraPackAccess: true }, fixture: "none" },
        ],
      },
    ],
    retired: [],
  } as unknown as Manifest;
  const plan = "# a.b\n\n## skeleton\n- state: a.b.shown\n\n## locked\n- state: a.b.locked\n\n## both\n- state: a.b.locked\n- state: a.b.addon\n\n## owned\n- state: a.b.owned\n";
  assert.equal(checkpointAccess(plan, manifest, "a.b", "skeleton"), undefined);
  assert.equal(checkpointAccess(plan, manifest, "a.b", "locked"), "free");
  assert.throws(() => checkpointAccess(plan, manifest, "a.b", "both"), /different access \(free, addOnOnly\): pass --access/);
  // A map of access fields seeds as the JSON --access takes, its keys sorted.
  assert.equal(checkpointAccess(plan, manifest, "a.b", "owned"), '{"accessLevel":"addOnOnly","bonusPackAccess":true,"extraPackAccess":true}');
});

test("tests stopped at the time limit fail as test-timeout, naming those still running when the output shows them", () => {
  const output = "◇ Test headingIsBold() started.\n✔ Test headingIsBold() passed after 1 seconds.\n◇ Test panelIsGreen() started.\n";
  const failure = timedOut("WelcomeFeatureTests", output, "evidence/x/ios-test.log");
  assert.equal(failure.id, "test-timeout");
  assert.match(failure.message, /^WelcomeFeatureTests ran past 10 minutes and were stopped: .*\(still running: panelIsGreen\)/);
  assert.doesNotMatch(timedOut("T", "", "log").message, /still running/);
});
