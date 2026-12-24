import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { canBe, entryBlockers, flowTestIds, nextReachable } from "./entry.ts";
import { type Manifest, loadManifest } from "./manifest.ts";
import { FIXTURE } from "../testing.ts";
import { ROOT } from "./util.ts";

test("a flow's path: subflows in place with their env, not conditional, optional or not-visible steps", () => {
  const dir = mkdtempSync(join(tmpdir(), "entry-"));
  mkdirSync(join(dir, "subflows"));
  writeFileSync(join(dir, "subflows/open-tab.yaml"), "appId: x\n---\n- tapOn:\n    id: TabBar_${TAB}\n- assertVisible:\n    id: ${SCREEN}\n");
  writeFileSync(
    join(dir, "flow.yaml"),
    [
      "appId: x",
      "---",
      "- runFlow:",
      "    when:",
      "      visible:",
      "        id: Initialise_SignInLink",
      "    file: subflows/missing.yaml",
      "- extendedWaitUntil:",
      "    visible:",
      "      id: Login_Screen",
      "    optional: true",
      "- assertNotVisible:",
      "    id: Register_Screen",
      "- runFlow:",
      "    file: subflows/open-tab.yaml",
      "    env:",
      "      TAB: Menu",
      "      SCREEN: MenuIndex_Screen",
      "- tapOn:",
      "    id: MenuMyProfile_Link",
    ].join("\n"),
  );
  assert.deepEqual(flowTestIds(join(dir, "flow.yaml")), ["TabBar_Menu", "MenuIndex_Screen", "MenuMyProfile_Link"]);
});

test("a template screen can be any screen it matches", () => {
  assert.ok(canBe("AssessmentGrading${GRADE}", "AssessmentGradingScale"));
  assert.ok(!canBe("AssessmentGrading${GRADE}", "AssessmentGuide"));
  assert.ok(canBe("Login", "Login") && !canBe("Login", "LoginX"));
});

test("a state's path is what it crosses before the feature's own screens, or its session's launch", () => {
  const manifest = {
    features: [
      { feature: "a.start", screens: ["Initialise"], states: [], status: { ios: "pending" } },
      { feature: "a.login", screens: ["Login"], states: [{ id: "a.login.empty", session: "signed-out", fixture: "none" }], status: { ios: "pending" } },
      { feature: "t.today", screens: ["TodayIndex"], states: [{ id: "t.today.shown", session: "signed-in", fixture: "none" }], status: { ios: "accepted" } },
    ],
    flows: [],
    retired: [],
  } as unknown as Manifest;
  assert.deepEqual(entryBlockers(ROOT, manifest, "a.login", "ios"), [{ state: "a.login.empty", via: "the signed-out launch", features: ["a.start"] }]);
  assert.deepEqual(entryBlockers(ROOT, manifest, "t.today", "ios"), []);
  assert.equal(nextReachable(ROOT, manifest, "ios"), "a.start");
});

test("the manifest: auth.login waits for the screens it is reached through (#114)", () => {
  // auth.initialise as it was before it was accepted, so the case holds once it is.
  const manifest = loadManifest(FIXTURE);
  manifest.features = manifest.features.map((f) => (f.feature === "auth.initialise" ? { ...f, status: { ios: "pending", android: "pending" } } : f));
  const login = new Set(entryBlockers(FIXTURE, manifest, "auth.login", "ios").flatMap((b) => b.features));
  assert.ok(login.has("auth.initialise"));
  assert.deepEqual(entryBlockers(FIXTURE, manifest, "today.index", "ios"), []);
});
