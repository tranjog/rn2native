// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PROTECTED, changedSinceMain, commitsOutsideMm, lockedHashes, lockedTestChanges, otherFeature, passedGates, progressScore, protectedChanges, reusableCycle, reuseGate } from "./gate.ts";
import { completedFlows, unportedScreens } from "./journey.ts";
import type { Manifest } from "./manifest.ts";
import { fileHash } from "./lock.ts";
import { run } from "./util.ts";
import {
  type Answer,
  changedLines,
  extractReview,
  inChanges,
  packetAnswers,
  previousReview,
  reviewerRole,
  snapshotTree,
  toFailure,
  triage,
  truncated,
  validateReview,
} from "./review.ts";

test("each feature changes only its own module", () => {
  assert.equal(otherFeature("ios/Modules/Sources/Features/TimelineIndex/TimelineIndexModel.swift", "timeline.index"), false);
  assert.equal(otherFeature("ios/Modules/Tests/Features/TimelineIndexTests/A.swift", "timeline.index"), false);
  assert.equal(otherFeature("ios/Modules/Tests/Features/TimelineIndexSnapshots/A.swift", "timeline.index"), false);
  assert.equal(otherFeature("android/feature/timeline-index/src/main/A.kt", "timeline.index"), false);
  assert.equal(otherFeature("ios/Modules/Sources/Features/MenuIndex/MenuIndexModel.swift", "timeline.index"), true);
  assert.equal(otherFeature("ios/Modules/Tests/Features/MenuIndexTests/A.swift", "timeline.index"), true);
  assert.equal(otherFeature("android/feature/menu-index/src/main/A.kt", "timeline.index"), true);
  assert.equal(otherFeature("ios/App/RootView.swift", "timeline.index"), false);
});

test("protected paths cover tooling, settings, the lock and generated code", () => {
  const isProtected = (path: string) => PROTECTED.some((p) => p.test(path));
  for (const path of [".rn2native/config.json", ".agents/skills/port-implement/SKILL.md", "plans/timeline.index.lock", "ios/Modules/Package.swift", ".swiftlint.yml", "ios/Modules/Sources/Core/Generated/TestIDs.swift", "android/core/src/main/kotlin/com/example/myapp/core/generated/TestIds.kt", "docs/architecture-ios.md", "reference/rn"])
    assert.ok(isProtected(path), path);
  for (const path of ["plans/timeline.index.md", "ios/Modules/Sources/Features/TimelineIndex/A.swift", "android/app/build.gradle.kts", "shared/e2e/checkpoints/timeline.index/skeleton.yaml"]) assert.ok(!isProtected(path), path);
});

/** A repo with main, and a feature branch with `commits` (path → content, message). */
const repo = (commits: Array<{ files: Record<string, string>; message: string }>) => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-gate-"));
  // Without GIT_DIR and friends: inside a git hook they point at the real repository (a worktree's
  // GIT_DIR is absolute), and these commands would commit there instead of in `dir`.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  mkdirSync(join(dir, "ios/Modules"), { recursive: true });
  mkdirSync(join(dir, "plans"), { recursive: true });
  writeFileSync(join(dir, "ios/Modules/Package.swift"), 'let features = [\n  // port-scaffold: features\n    "MenuIndex"\n]\n');
  writeFileSync(join(dir, "plans/timeline.index.lock"), "{}\n");
  git("add", ".");
  git("commit", "-q", "-m", "main");
  git("checkout", "-q", "-b", "feature/timeline.index");
  for (const commit of commits) {
    for (const [path, content] of Object.entries(commit.files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git("add", ".");
    git("commit", "-q", "-m", commit.message);
  }
  return dir;
};

test("the lock may change only in rn2native plan check, rn2native tests lock and rn2native tests relock commits", () => {
  const ok = repo([{ files: { "plans/timeline.index.lock": '{"a":1}\n' }, message: "tests: timeline.index\n\nPort-Tests: timeline.index/skeleton/ios" }]);
  assert.deepEqual(protectedChanges(ok, "timeline.index", changedSinceMain(ok)), []);
  const relocked = repo([
    { files: { "plans/timeline.index.lock": '{"a":1}\n' }, message: "tests: timeline.index\n\nPort-Tests: timeline.index/skeleton/android" },
    { files: { "plans/timeline.index.lock": '{"a":4}\n' }, message: "tests: relock timeline.index skeleton/android\n\nPort-Tests-Relock: timeline.index/skeleton/android" },
  ]);
  assert.deepEqual(protectedChanges(relocked, "timeline.index", changedSinceMain(relocked)), []);
  const bad = repo([{ files: { "plans/timeline.index.lock": '{"a":2}\n' }, message: "edit the lock" }]);
  assert.deepEqual(protectedChanges(bad, "timeline.index", changedSinceMain(bad)).map((f) => f.file), ["plans/timeline.index.lock"]);
  // Uncommitted changes to the lock are never rn2native's.
  writeFileSync(join(ok, "plans/timeline.index.lock"), '{"a":3}\n');
  assert.deepEqual(protectedChanges(ok, "timeline.index", changedSinceMain(ok)).map((f) => f.file), ["plans/timeline.index.lock"]);
});

test("another feature's files are protected unless a writes line grants its main sources", () => {
  const source = "ios/Modules/Sources/Features/MenuIndex/MenuIndexModel.swift";
  const tests = "ios/Modules/Tests/Features/MenuIndexTests/A.swift";
  const plan = (writes: string) => `# timeline.index\n\n## skeleton\n- behavior: x | reference/rn/a.ts:1\n- writes: ${writes} | shared state\n`;
  const granted = repo([{ files: { "plans/timeline.index.md": plan(`${source} ${tests}`), [source]: "a\n", [tests]: "b\n" }, message: "port" }]);
  // The source is granted; the tests stay protected even when a writes line names them.
  assert.deepEqual(protectedChanges(granted, "timeline.index", changedSinceMain(granted)).map((f) => f.file), [tests]);
  const ungranted = repo([{ files: { "plans/timeline.index.md": plan("ios/App/A.swift"), [source]: "a\n" }, message: "port" }]);
  assert.deepEqual(protectedChanges(ungranted, "timeline.index", changedSinceMain(ungranted)).map((f) => f.file), [source]);
});

test("the manifest may change only in rn2native pr open commits", () => {
  const ok = repo([{ files: { "docs/parity-manifest.yaml": "accepted\n" }, message: "manifest: accept timeline.index\n\nPort-PR: timeline.index" }]);
  assert.deepEqual(protectedChanges(ok, "timeline.index", changedSinceMain(ok)), []);
  const bad = repo([{ files: { "docs/parity-manifest.yaml": "edited\n" }, message: "edit the manifest" }]);
  assert.deepEqual(protectedChanges(bad, "timeline.index", changedSinceMain(bad)).map((f) => f.file), ["docs/parity-manifest.yaml"]);
});

test("main's changes to a protected file, merged in by a sync, don't count against the feature", () => {
  const dir = repo([{ files: { "docs/parity-manifest.yaml": "base\n" }, message: "manifest: start\n\nPort-PR: timeline.index" }]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  // Main accepts another feature in the manifest, and the sync merges it in (rn2native feature sync).
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "docs-other.txt"), "x\n");
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs/parity-manifest.yaml"), "main\n");
  git("add", ".");
  git("commit", "-q", "-m", "manifest on main");
  git("checkout", "-q", "feature/timeline.index");
  try {
    git("merge", "-q", "--no-edit", "main");
  } catch {
    writeFileSync(join(dir, "docs/parity-manifest.yaml"), "main\nbase\n");
    git("add", ".");
    git("commit", "-q", "--no-edit");
  }
  writeFileSync(join(dir, "docs/parity-manifest.yaml"), "main\naccepted\n");
  git("add", ".");
  git("commit", "-q", "-m", "manifest: accept timeline.index\n\nPort-PR: timeline.index");
  assert.deepEqual(protectedChanges(dir, "timeline.index", changedSinceMain(dir)), []);
});

test("Package.swift may only gain this feature, as the scaffolder adds it", () => {
  const scaffolded = repo([{ files: { "ios/Modules/Package.swift": 'let features = [\n  // port-scaffold: features\n    "MenuIndex",\n    "TimelineIndex",\n]\n' }, message: "scaffold" }]);
  assert.deepEqual(protectedChanges(scaffolded, "timeline.index", changedSinceMain(scaffolded)), []);
  const edited = repo([{ files: { "ios/Modules/Package.swift": 'let features = [\n  // port-scaffold: features\n    "MenuIndex",\n    "Other",\n]\n' }, message: "edit" }]);
  assert.deepEqual(protectedChanges(edited, "timeline.index", changedSinceMain(edited)).map((f) => f.file), ["ios/Modules/Package.swift"]);
});

test("untracked files and other features' modules are found", () => {
  const dir = repo([]);
  mkdirSync(join(dir, "android/feature/menu-index/src"), { recursive: true });
  writeFileSync(join(dir, "android/feature/menu-index/src/A.kt"), "");
  writeFileSync(join(dir, "mise.toml"), "");
  assert.deepEqual(
    protectedChanges(dir, "timeline.index", changedSinceMain(dir)).map((f) => f.file),
    ["android/feature/menu-index/src/A.kt", "mise.toml"],
  );
});

test("no_progress scores a later gate as progress, then fewer failures", () => {
  assert.ok(progressScore("behavior", 5) < progressScore("integrity", 1));
  assert.ok(progressScore("review", 2) < progressScore("review", 3));
  assert.ok(progressScore("journey", 999) < progressScore("behavior", 0));
});

test("a flow is completed when its other required features are accepted on the platform", () => {
  const manifest = {
    features: [
      { feature: "auth.login", status: { ios: "accepted", android: "pending" } },
      { feature: "timeline.index", status: { ios: "pending", android: "pending" } },
    ],
    flows: [
      { id: "help", kind: "maestro", requires: ["timeline.index"] },
      { id: "sign-in", kind: "maestro", requires: ["auth.login", "timeline.index"] },
      { id: "manual", kind: "manual", requires: ["timeline.index"] },
      { id: "other", kind: "maestro", requires: ["auth.login"] },
    ],
  } as unknown as Manifest;
  assert.deepEqual(completedFlows(manifest, "timeline.index", "ios").map((f) => f.id), ["help", "sign-in"]);
  assert.deepEqual(completedFlows(manifest, "timeline.index", "android").map((f) => f.id), ["help"]);
});

test("the journey's unported screens are other features' not accepted on the platform", () => {
  const manifest = {
    features: [
      { feature: "today.flow-index", screens: ["FlowIndex"], status: { ios: "planned", android: "planned" } },
      { feature: "timeline.index", screens: ["TimelineIndex"], status: { ios: "accepted", android: "accepted" } },
      { feature: "today.onboarding", screens: ["Onboarding"], status: { ios: "planned", android: "accepted" } },
    ],
    flows: [],
  } as unknown as Manifest;
  assert.deepEqual(unportedScreens(manifest, "today.flow-index", "ios"), ["Onboarding"]);
  assert.deepEqual(unportedScreens(manifest, "today.flow-index", "android"), []);
});

test("the review's JSON is the last rn2native-review/1 object in the output", () => {
  const output = 'Thinking {"not":"it"}\n```json\n{ "schema": "rn2native-review/1", "findings": [] }\n```\n';
  assert.deepEqual(extractReview(output), { schema: "rn2native-review/1", findings: [] });
  assert.equal(extractReview("no json here"), null);
});

test("a finding needs a known rule, an existing rn_ref or two locations", () => {
  const rules = new Set(["IOS-ARCH-001"]);
  const refOk = (ref: string) => ref === "reference/rn/app/a.tsx:3";
  const finding = (extra: Record<string, unknown>) => ({ severity: "major", rule: null, rn_ref: null, locations: ["ios/A.swift:1"], problem: "p", fix: "f", ...extra });
  const check = (...findings: unknown[]) => validateReview({ schema: "rn2native-review/1", findings }, rules, refOk);
  assert.deepEqual(check(finding({ rule: "IOS-ARCH-001" })).errors, []);
  assert.deepEqual(check(finding({ rn_ref: "reference/rn/app/a.tsx:3" })).errors, []);
  assert.deepEqual(check(finding({ locations: ["a:1", "b:2"] })).errors, []);
  assert.equal(check(finding({ rule: "IOS-ARCH-999" })).errors.length, 1);
  assert.equal(check(finding({ rn_ref: "reference/rn/app/missing.tsx:3" })).errors.length, 1);
  assert.equal(check(finding({ rule: "IOS-ARCH-001", severity: "critical" })).errors.length, 1);
  assert.equal(check(finding({ rule: "IOS-ARCH-001" })).findings.length, 1);
  assert.equal(validateReview(null, rules, refOk).errors.length, 1);
});

test("review routing and retries: high-risk features get reviewer-high-risk; a truncated reviewer is retried", () => {
  assert.equal(reviewerRole("high"), "reviewer-high-risk");
  assert.equal(reviewerRole("medium"), "reviewer");
  assert.equal(reviewerRole(undefined), "reviewer");
  // The timeline.index skeleton's parity reviewer, stuck repeating "Now." until the limit.
  assert.ok(truncated([{ id: "agent-failed", message: "pi exited 1: Response was truncated: the model reached its output token limit." }]));
  assert.ok(!truncated([{ id: "agent-failed", message: "pi exited 1: connection refused" }]));
});

test("answered findings: the reviewer restates one by its answer id, which makes it a disputed finding", () => {
  const rules = new Set(["IOS-ARCH-001"]);
  const finding = { severity: "major", rule: "IOS-ARCH-001", rn_ref: null, locations: ["ios/A.swift:1"], problem: "p", fix: "f" };
  const check = (extra: Record<string, unknown>, ids = new Set(["A1"])) => validateReview({ schema: "rn2native-review/1", findings: [{ ...finding, ...extra }] }, rules, () => false, ids);
  assert.deepEqual(check({ answer: "A1" }).errors, []);
  assert.deepEqual(check({ answer: null, needs: "plan" }).errors, []);
  assert.equal(check({ answer: "A2" }).errors.length, 1);
  assert.equal(check({ needs: "code" }).errors.length, 1);

  const plain = toFailure("parity", check({}).findings[0], "out.txt", "parity-1");
  assert.equal(plain.id, "finding");
  assert.equal(plain.finding_id, "parity-1");
  const disputed = toFailure("parity", check({ answer: "A1" }).findings[0], "out.txt", "parity-2");
  assert.equal(disputed.id, "disputed-finding");
  assert.equal(disputed.answer, "A1");
  assert.equal(toFailure("parity", check({ needs: "plan" }).findings[0], "out.txt").needs, "plan");

  const answer: Answer = { id: "A1", cycle: 6, finding_id: "parity-1", kind: "parity", finding: check({}).findings[0], note: "n", ref: "ios/A.swift:1", at: "x" };
  assert.deepEqual(packetAnswers([answer], "arch"), []);
  assert.deepEqual(packetAnswers([answer], "parity"), [{ id: "A1", finding: { problem: "p", fix: "f", locations: ["ios/A.swift:1"], rule: "IOS-ARCH-001", rn_ref: null }, note: "n", ref: "ios/A.swift:1" }]);
});

test("a later review reads only the changes: snapshots diff, and new findings outside them are noted", () => {
  const repo = mkdtempSync(join(tmpdir(), "port-review-"));
  const git = (...args: string[]) => run("git", args, { cwd: repo, timeoutMinutes: 1 });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  mkdirSync(join(repo, "ios"));
  writeFileSync(join(repo, "ios/A.swift"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n");
  const first = snapshotTree(repo, "ios");
  assert.ok(first);
  // The snapshot leaves the real index alone: the file is still untracked.
  assert.equal(git("status", "--porcelain").stdout.trim(), "?? ios/");
  writeFileSync(join(repo, "ios/A.swift"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT\nnine\nten\n");
  const second = snapshotTree(repo, "ios");
  const delta = git("diff", first!, second!, "--", "ios/").stdout;
  const ranges = changedLines(delta);
  assert.deepEqual(ranges.get("ios/A.swift"), [[5, 10]]);
  assert.ok(inChanges(["ios/A.swift:8"], ranges));
  assert.ok(!inChanges(["ios/A.swift:2", "ios/B.swift:8"], ranges));

  const f = (extra: Record<string, unknown>) => ({ severity: "major", rule: null, rn_ref: null, locations: ["ios/A.swift:2"], problem: "p", fix: "f", ...extra }) as never;
  const sorted = triage([f({}), f({ locations: ["ios/A.swift:8"] }), f({ previous: "arch-1" }), f({ answer: "A1" }), f({ severity: "minor", locations: ["ios/A.swift:8"] })], ranges);
  assert.deepEqual(sorted.failing, [1, 2, 3]);
  assert.deepEqual(sorted.noted, [
    { index: 0, reason: "outside-changes" },
    { index: 4, reason: "minor" },
  ]);
  // A full review notes only minor findings.
  assert.deepEqual(triage([f({}), f({ severity: "minor" })], null).failing, [0]);
  const partial = f({ severity: "minor", problem: "Decision shop.cart-bug-2 says prices round half up, but only the subtotal does" });
  assert.deepEqual(triage([partial], null).failing, [0], "a minor finding about an approved decision still fails the gate");
  assert.deepEqual(triage([f({ severity: "minor", problem: "the bug icon is 2pt too small" })], null).failing, []);

  // The next review finds the latest record of its kind.
  mkdirSync(join(repo, "runs/r/gate-2/review/arch"), { recursive: true });
  mkdirSync(join(repo, "runs/r/gate-3/review/parity"), { recursive: true });
  writeFileSync(join(repo, "runs/r/gate-2/review/arch/review.json"), JSON.stringify({ base: "b", tree: first, findings: [] }));
  writeFileSync(join(repo, "runs/r/gate-3/review/parity/review.json"), JSON.stringify({ base: "b", tree: second, findings: [] }));
  assert.equal(previousReview(repo, "runs/r", "arch")?.tree, first);
  assert.equal(previousReview(repo, "runs/r", "parity")?.tree, second);
  assert.equal(previousReview(repo, "runs/none", "arch"), null);
  rmSync(repo, { recursive: true, force: true });
});

test("a restated finding names one of the packet's previous findings", () => {
  const finding = { severity: "major", rule: "IOS-ARCH-001", rn_ref: null, locations: ["ios/A.swift:1"], problem: "p", fix: "f" };
  const check = (previous: string) => validateReview({ schema: "rn2native-review/1", findings: [{ ...finding, previous }] }, new Set(["IOS-ARCH-001"]), () => false, new Set(), new Set(["arch-1"]));
  assert.deepEqual(check("arch-1").errors, []);
  assert.equal(check("arch-2").errors.length, 1);
  assert.equal(toFailure("arch", check("arch-1").findings[0], "o", "arch-1").previous, "arch-1");
});

test("a test file a later checkpoint locks again must match that lock, not the earlier one", () => {
  const files = (model: string) => ({ "ios/Tests/ModelTests.swift": model });
  const hashes = lockedHashes({
    schema: "rn2native-lock/1",
    feature: "timeline.index",
    plan: null,
    tests: {
      "help-chat/ios": { tests: [], files: { ...files("new"), "shared/e2e/checkpoints/timeline.index/help-chat.yaml": "flow" }, locked_at: "2026-11-16T10:40:00Z" },
      "skeleton/ios": { tests: [], files: { ...files("old"), "shared/e2e/checkpoints/timeline.index/skeleton.yaml": "flow" }, locked_at: "2026-11-15T09:24:00Z" },
    },
  });
  assert.deepEqual(hashes.get("ios/Tests/ModelTests.swift"), { key: "help-chat/ios", hash: "new" });
  assert.equal(hashes.get("shared/e2e/checkpoints/timeline.index/skeleton.yaml")?.key, "skeleton/ios");
});

test("an owner's relock of an earlier checkpoint makes its hash the one that counts", () => {
  const hashes = lockedHashes({
    schema: "rn2native-lock/1",
    feature: "timeline.index",
    plan: null,
    tests: {
      "skeleton/ios": { tests: [], files: { "t.swift": "relocked" }, locked_at: "2026-11-15T09:00:00Z", relocks: [{ at: "2026-11-17T09:00:00Z", reason: "r", files: ["t.swift"] }] },
      "help-chat/ios": { tests: [], files: { "t.swift": "chat" }, locked_at: "2026-11-16T10:00:00Z" },
    },
  });
  assert.equal(hashes.get("t.swift")?.hash, "relocked");
});

test("commits on the branch without an rn2native trailer are listed, not failed", () => {
  const dir = repo([
    { files: { "plans/timeline.index.md": "plan" }, message: "plan: timeline.index\n\nPort-Plan: timeline.index" },
    { files: { "ios/x.swift": "x" }, message: "scaffold by hand\n\nPort-Scaffold is mentioned but not as a trailer" },
    { files: { "ios/y.swift": "y" }, message: "checkpoint: timeline.index skeleton ios\n\nPort-Checkpoint: timeline.index/skeleton/ios" },
  ]);
  assert.deepEqual(commitsOutsideMm(dir).map((c) => c.subject), ["scaffold by hand"]);
});

test("in a lane, the gate leaves the other platform's locked test files to that lane", () => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-lane-lock-"));
  const ios = "ios/Modules/Tests/Features/ABTests/ABModelTests.swift";
  const android = "android/feature/a-b/src/test/kotlin/ABViewModelTest.kt";
  for (const file of [ios, android]) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "locked\n");
  }
  mkdirSync(join(root, "plans"));
  const locked = (file: string) => ({ files: { [file]: fileHash(join(root, file)) }, tests: [], flow: null, locked_at: "2026-12-06T07:00:00Z" });
  writeFileSync(join(root, "plans/a.b.lock"), JSON.stringify({ schema: "rn2native-lock/1", feature: "a.b", plan: null, tests: { "skeleton/ios": locked(ios), "skeleton/android": locked(android) } }));
  // The iOS lane's tests agent adds the next checkpoint's tests to its locked file.
  writeFileSync(join(root, ios), "locked\nand the next checkpoint's tests\n");
  assert.deepEqual(lockedTestChanges(root, "a.b", "android"), []);
  assert.deepEqual(lockedTestChanges(root, "a.b", "ios").map((f) => f.file), [ios]);
  assert.deepEqual(lockedTestChanges(root, "a.b", undefined).map((f) => f.file), [ios]);
  writeFileSync(join(root, android), "changed\n");
  assert.deepEqual(lockedTestChanges(root, "a.b", "android").map((f) => f.file), [android]);
  rmSync(root, { recursive: true, force: true });
});

test("a cycle passed every gate before the one it stopped at, and that one when it passed", () => {
  assert.deepEqual(passedGates({ gate: "journey", status: "PASS" }), ["integrity", "behavior", "journey"]);
  assert.deepEqual(passedGates({ gate: "journey", status: "FAIL" }), ["integrity", "behavior"]);
  assert.deepEqual(passedGates({ gate: "integrity", status: "INFRA" }), []);
});

test("behavior and journey results are reused only on the same tree, tooling and RN captures", () => {
  const at = "2026-12-16T00:00:00Z";
  const history = [
    { cycle: 1, through: "behavior" as const, status: "PASS" as const, gate: "behavior" as const, failures_total: 0, tree: "t1", at, tooling: "x" },
    { cycle: 2, through: "review" as const, status: "FAIL" as const, gate: "review" as const, failures_total: 2, tree: "t2", at, tooling: "x", journey_key: "k" },
  ];
  const current = { tree: "t2", tooling: "x", journeyKey: "k" };
  // Cycle 2 passed behavior and journey on t2 before review failed.
  assert.equal(reusableCycle(history, "behavior", current), 2);
  assert.equal(reusableCycle(history, "journey", current), 2);
  // Review, visual and integrity always run.
  assert.equal(reusableCycle(history, "review", current), null);
  assert.equal(reusableCycle(history, "integrity", current), null);
  // A changed tree, tooling or RN capture runs the gate again.
  assert.equal(reusableCycle(history, "journey", { ...current, tree: "t3" }), null);
  assert.equal(reusableCycle(history, "behavior", { ...current, tooling: "y" }), null);
  assert.equal(reusableCycle(history, "journey", { ...current, journeyKey: "k2" }), null);
  // Cycle 1 passed only behavior on t1.
  assert.equal(reusableCycle(history, "behavior", { ...current, tree: "t1" }), 1);
  assert.equal(reusableCycle(history, "journey", { ...current, tree: "t1" }), null);
  // Records from before the cache (no tooling field) are never reused.
  assert.equal(reusableCycle([{ ...history[0], tooling: undefined }], "behavior", { ...current, tree: "t1" }), null);
});

test("a reused journey copies its screens into the new cycle and points its data there", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "rn2native-gate-reuse-"));
  const run = join(root, "evidence/runs/r1");
  mkdirSync(join(run, "gate-2/journey/f_cp/01-Today"), { recursive: true });
  writeFileSync(join(run, "gate-2/journey/f_cp/01-Today/state.json"), "{}");
  writeFileSync(join(run, "gate-2/ios-test.log"), "ok");
  const runs = { "f/cp": "evidence/runs/r1/gate-2/journey/f_cp" };
  writeFileSync(join(run, "gate-2/result.json"), JSON.stringify({ data: { journey: { runs }, tests_run: 4, required: 2, tooling_sha: "t" } }));
  mkdirSync(join(run, "gate-3"), { recursive: true });
  const scope = { feature: "f", checkpoint: "cp", platform: "ios" as const, root, run: { run_id: "r1" } as never, dir: "evidence/runs/r1/gate-3" };
  const journey = reuseGate(scope, "journey", 2);
  assert.equal(journey.status, "PASS");
  assert.deepEqual(journey.data, { journey: { runs: { "f/cp": "evidence/runs/r1/gate-3/journey/f_cp" } } });
  assert.ok(existsSync(join(run, "gate-3/journey/f_cp/01-Today/state.json")));
  const behavior = reuseGate(scope, "behavior", 2);
  assert.deepEqual(behavior.data, { tests_run: 4, required: 2 });
  assert.equal(readFileSync(join(run, "gate-3/ios-test.log"), "utf8"), "ok");
  rmSync(root, { recursive: true, force: true });
});
