// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type CheckDef, type CiRecord, END, START, decide, loadChecks, relevantFiles, renderChecklist, withChecklist } from "./ci.ts";

import { FIXTURE as ROOT } from "../testing.ts";

const CHECKS = loadChecks(ROOT);
const byId = (id: string) => CHECKS.find((c) => c.id === id)!;
const runs = (files: string[], tier: "push" | "pr" = "pr") => CHECKS.filter((c) => c.tiers.includes(tier) && relevantFiles(c, files).length).map((c) => c.id);

test("a Markdown-only change runs no check", () => {
  assert.deepEqual(runs(["README.md", "docs/tooling-contract.md", "plans/timeline.index.md", "ios/README.md", "templates/x/README.md"]), []);
  assert.deepEqual(runs([".github/pull_request_template.md"]), []);
});

test("each kind of change runs only the checks that read it", () => {
  assert.deepEqual(runs(["ios/Modules/Sources/Features/TimelineIndex/TimelineIndexView.swift"]), ["lint-swift", "ios"]);
  assert.deepEqual(runs(["ios/Modules/Sources/Features/TimelineIndex/TimelineIndexView.swift"], "push"), ["lint-swift"]);
  assert.deepEqual(runs(["android/feature/timeline-index/src/main/kotlin/A.kt"]), ["lint-kotlin", "android"]);
  assert.deepEqual(runs(["docs/parity-manifest.yaml"]), ["manifest"]);
  assert.deepEqual(runs(["reference/rn"]), ["manifest"]);
  assert.deepEqual(runs(["shared/design/tokens.json"]), ["generated", "ios", "android"]);
  assert.deepEqual(runs(["shared/e2e/flows/help.yaml"]), ["manifest"]);
  assert.deepEqual(runs(["shared/e2e/fixtures/signed-in.json"]), ["manifest", "ios", "android"]);
  assert.deepEqual(runs([".swift-format"]), ["lint-swift"]);
});

const check: CheckDef = { id: "ios", title: "iOS", tiers: ["pr"], paths: ["ios/**"], ignore: ["**/*.md"] };
const record = (commit: string, status: "passed" | "failed", tier: "push" | "pr" = "pr"): CiRecord => ({
  schema: "rn2native-ci/1",
  commit,
  base: "base",
  tier,
  at: "2026-11-16T10:00:00.000Z",
  checks: [{ id: "ios", title: "iOS", tier, status, at: commit }],
  tools: {},
});

test("a check passed on an earlier commit is reused while none of its paths changed since", () => {
  const branch = ["ios/a.swift", "docs/x.md"];
  assert.deepEqual(decide(check, "pr", ["docs/x.md"], []), { action: "skip" });
  assert.deepEqual(decide(check, "pr", branch, []), { action: "run" });
  const reused = decide(check, "pr", branch, [{ commit: "p1", record: record("p1", "passed"), changedSince: ["docs/x.md", "ios/notes.md"] }]);
  assert.equal(reused.action, "reuse");
  assert.equal(reused.action === "reuse" && reused.entry.at, "p1");
  // A relevant change since, a failure, or a pass of a lesser tier runs it again.
  assert.deepEqual(decide(check, "pr", branch, [{ commit: "p1", record: record("p1", "passed"), changedSince: ["ios/b.swift"] }]), { action: "run" });
  assert.deepEqual(decide(check, "pr", branch, [{ commit: "p1", record: record("p1", "failed"), changedSince: [] }]), { action: "run" });
  assert.deepEqual(decide(check, "pr", branch, [{ commit: "p1", record: record("p1", "passed", "push"), changedSince: [] }]), { action: "run" });
  assert.equal(decide(check, "push", branch, [{ commit: "p1", record: record("p1", "passed", "pr"), changedSince: [] }]).action, "reuse");
});

test("the checklist ticks passed and skipped checks and says where a pass came from", () => {
  const rec: CiRecord = {
    ...record("head000", "passed"),
    checks: [
      { id: "generated", title: byId("generated").title, tier: "pr", status: "skipped" },
      { id: "manifest", title: byId("manifest").title, tier: "pr", status: "passed", at: "head000" },
      { id: "ios", title: byId("ios").title, tier: "pr", status: "passed", at: "earlier" },
      { id: "lint-swift", title: byId("lint-swift").title, tier: "pr", status: "failed", reason: "2 findings" },
      { id: "lint-kotlin", title: byId("lint-kotlin").title, tier: "pr", status: "not-run", reason: "an earlier check failed" },
    ],
  };
  const md = renderChecklist(CHECKS, rec, "head000");
  assert.match(md, /- \[x\] Generated Swift and Kotlin match shared\/: skipped, no relevant changes/);
  assert.match(md, /- \[x\] Parity manifest matches the reference: passed\n/);
  assert.match(md, /- \[x\] iOS: .*: passed at `earlier`, no relevant changes since/);
  assert.match(md, /- \[ \] Swift lint .*: \*\*failed\*\*: 2 findings/);
  assert.match(md, /- \[ \] Kotlin lint .*: not run \(an earlier check failed\)/);
  // A record for another commit ticks nothing.
  assert.doesNotMatch(renderChecklist(CHECKS, rec, "newer00"), /- \[x\]/);
  // A push-tier record says the builds weren't in it.
  assert.match(renderChecklist(CHECKS, { ...rec, tier: "push", checks: [] }, "head000"), /- \[ \] iOS: .*: not run \(not in the push tier\)/);
});

test("the checklist replaces the marked block, or goes before the footer", () => {
  const block = `${START}\nnew\n${END}`;
  assert.equal(withChecklist(`a\n${START}\nold\n${END}\nb`, block), `a\n${block}\nb`);
  assert.equal(withChecklist("body\n\n🤖 Opened by x", block), `body\n\n${block}\n\n🤖 Opened by x`);
  assert.equal(withChecklist("body\n", block), `body\n\n${block}\n`);
});

test("the PR template's checklist lists every check", () => {
  const template = readFileSync(join(ROOT, ".github/pull_request_template.md"), "utf8");
  const block = template.slice(template.indexOf(START), template.indexOf(END) + END.length);
  assert.equal(block, renderChecklist(CHECKS, null, ""));
});

test("a project without its own checks.json gets the default checks, for the layout rn2native new writes", () => {
  const bare = mkdtempSync(join(tmpdir(), "rn2native-checks-"));
  const ids = loadChecks(bare).map((check) => check.id);
  assert.deepEqual(ids, CHECKS.map((check) => check.id));
  const swift = loadChecks(bare).find((check) => check.id === "lint-swift")!;
  assert.deepEqual(relevantFiles(swift, ["ios/AnyApp.xcodeproj/project.pbxproj"]), ["ios/AnyApp.xcodeproj/project.pbxproj"]);
});
