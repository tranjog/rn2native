// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { UsageError } from "./result.ts";

import { TOOL_SIGNATURE, appendRepair, feedbackAllowed, feedbackArgs, feedbackText, platformOf, writeChecked } from "./feedback.ts";
import { validateProposals } from "./harvest.ts";
import { appliesTo, checkPlan, isRepair, parsePlan, refsOf } from "./plan.ts";

const PLAN = "# timeline.index\n\n## skeleton\n- behavior: Shows the root | reference/rn/app/a.tsx:1\n- state: timeline.index.loading\n";
const comment = (id: number, body: string, path: string | null = null, line: number | null = null) => ({ id, kind: "inline" as const, author: "owner", body, path, line, url: `https://example.test/${id}` });

test("a comment's platform comes from its file", () => {
  assert.equal(platformOf({ path: "ios/Modules/A.swift" }), "ios");
  assert.equal(platformOf({ path: "android/feature/a/A.kt" }), "android");
  assert.equal(platformOf({ path: "shared/x.json" }), "both");
  assert.equal(platformOf({ path: null }), "both");
});

test("feedback text is one line without pipes, with its location", () => {
  assert.equal(feedbackText({ body: "Use the token\n\nnot | a literal", path: "ios/A.swift", line: 12 }), "ios/A.swift:12: Use the token not / a literal");
  assert.equal(feedbackText({ body: "x".repeat(300), path: null, line: null }).length, 240);
});

test("pr feedback appends a numbered repair checkpoint that plan check accepts", () => {
  const first = appendRepair(PLAN, parsePlan(PLAN).checkpoints, 21, [comment(1, "Rename the state field", "ios/A.swift", 3), comment(2, "Both platforms: spacing")]);
  assert.equal(first.name, "pr-21-repair-1");
  const parsed = parsePlan(first.text);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(checkPlan(parsed, "timeline.index", ["timeline.index.loading"], () => true), []);
  const repair = parsed.checkpoints[1];
  assert.ok(isRepair(repair));
  assert.deepEqual(refsOf(repair), []);
  assert.ok(appliesTo(repair, "ios") && appliesTo(repair, "android"));
  const second = appendRepair(first.text, parsed.checkpoints, 21, [comment(3, "Android only", "android/A.kt", 1)]);
  assert.equal(second.name, "pr-21-repair-2");
  const androidOnly = parsePlan(second.text).checkpoints[2];
  assert.ok(appliesTo(androidOnly, "android") && !appliesTo(androidOnly, "ios"));
  assert.ok(!isRepair(parsed.checkpoints[0]) && appliesTo(parsed.checkpoints[0], "ios"));
  // The same comment twice is a plan error.
  const twice = parsePlan(`${first.text}- feedback: both | 21#1 | again\n`);
  assert.ok(checkPlan(twice, "timeline.index", ["timeline.index.loading"], () => true).some((f) => f.message.includes("21#1 appears twice")));
});

test("harvest proposals account for every comment and every changed file", () => {
  const comments = [{ id: 1 }, { id: 2 }];
  const good = { schema: "rn2native-harvest/1", proposals: [{ comment: 1, decision: "rule", files: ["AGENTS.md"], summary: "s" }, { comment: 2, decision: "no-rule", files: [], summary: "PR-specific" }] };
  assert.deepEqual(validateProposals(good, comments, ["AGENTS.md"]).errors, []);
  assert.ok(validateProposals(good, comments, ["AGENTS.md", ".rn2native/config.json"]).errors.some((e) => e.includes("outside")));
  assert.ok(validateProposals(good, comments, ["AGENTS.md", "docs/architecture-ios.md"]).errors.some((e) => e.includes("no proposal names it")));
  assert.ok(validateProposals({ ...good, proposals: [good.proposals[0]] }, comments, ["AGENTS.md"]).errors.some((e) => e.includes("comment 2 has no proposal")));
  assert.ok(validateProposals({ ...good, proposals: [{ ...good.proposals[0], files: [] }, good.proposals[1]] }, comments, ["AGENTS.md"]).errors.length);
  assert.ok(validateProposals(null, comments, []).errors.length);
  assert.deepEqual(validateProposals(good, comments, ["skills/port-implement/SKILL.md", "AGENTS.md"].slice(1)).errors, []);
});

test("rn2native's own posts aren't feedback: escalations, the PR, and the panel's settled choices", () => {
  assert.ok(TOOL_SIGNATURE.test("Run x.\n\n🤖 Opened by `rn2native escalate`; only the owner merges."));
  assert.ok(TOOL_SIGNATURE.test("Settled by the panel (`t-ios-1`, A:3, majority): **Do A** (relock). The run goes on; confirm it in the PR's Panel choices."));
  assert.ok(TOOL_SIGNATURE.test("Settled by the panel (`t-ios-1`, A:3, majority): **Do A** (relock).\n\n🤖 Posted by `rn2native run`'s panel."));
  assert.ok(!TOOL_SIGNATURE.test("Task timer pauses (owner): keep the 2s pause between sides."));
  assert.ok(!TOOL_SIGNATURE.test("Why was this Settled by the panel (`x`)? Please redo it."));
});

test("an issue's feedback is its own repair checkpoint, on the platform asked for, and may follow a merged PR", () => {
  assert.deepEqual(feedbackArgs(["210"]), { pr: 210, issue: null, platform: null });
  assert.deepEqual(feedbackArgs(["210", "--issue", "213", "--platform", "android"]), { pr: 210, issue: 213, platform: "android" });
  for (const bad of [[], ["x"], ["210", "--issue"], ["210", "--issue", "0"], ["210", "--platform", "both"], ["210", "--issue", "1", "--issue", "2"], ["210", "extra"]])
    assert.throws(() => feedbackArgs(bad), UsageError, bad.join(" "));
  // PR comments need the PR open; an issue may follow a merged one, never a closed one.
  assert.deepEqual(
    [feedbackAllowed("OPEN", null), feedbackAllowed("MERGED", null), feedbackAllowed("OPEN", 213), feedbackAllowed("MERGED", 213), feedbackAllowed("CLOSED", 213)],
    [true, false, true, true, false],
  );
  const issue = appendRepair(PLAN, parsePlan(PLAN).checkpoints, 213, [comment(9001, "Black bars: use cover"), comment(9002, "Also the button")], { kind: "issue", platform: "android" });
  assert.equal(issue.name, "issue-213-repair-1");
  const parsed = parsePlan(issue.text);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(checkPlan(parsed, "timeline.index", ["timeline.index.loading"], () => true), []);
  const repair = parsed.checkpoints[1];
  assert.ok(isRepair(repair) && appliesTo(repair, "android") && !appliesTo(repair, "ios"));
  assert.deepEqual(repair.lines.map((l) => (l.kind === "feedback" ? l.id : "")), ["213#9001", "213#9002"]);
  // A PR's repair numbering is its own.
  assert.equal(appendRepair(issue.text, parsed.checkpoints, 210, [comment(1, "x")]).name, "pr-210-repair-1");
});

test("a repair checkpoint whose plan fails its check isn't left in the plan, so running again adds it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "feedback-")), "plan.md");
  writeFileSync(path, PLAN);
  const seen: string[] = [];
  const failed = writeChecked(path, PLAN, `${PLAN}\n## issue-2-repair-1\n`, () => (seen.push(readFileSync(path, "utf8")), { status: "FAIL" }));
  assert.equal(failed.status, "FAIL");
  assert.match(seen[0], /issue-2-repair-1/, "the check reads the new plan");
  assert.equal(readFileSync(path, "utf8"), PLAN);
  writeChecked(path, PLAN, `${PLAN}\n## issue-2-repair-1\n`, () => ({ status: "PASS" }));
  assert.match(readFileSync(path, "utf8"), /issue-2-repair-1/);
});
