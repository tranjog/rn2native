// node --test "tooling/mmcli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkPlan, excerptNear, parsePlan } from "./plan.ts";
import { planReviewRound, reviewLines } from "./planreview.ts";
import type { Finding } from "./review.ts";

const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "mm-plan-review-"));
  mkdirSync(join(dir, "reference/rn/app"), { recursive: true });
  const code = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  code[51] = '  const day = format(date, "dd MMMM");';
  writeFileSync(join(dir, "reference/rn/app/card.tsx"), code.join("\n"));
  return dir;
};

const PLAN = (cite: string) => `# a.b\n\n## skeleton\n- behavior: The card shows the day as dd MMMM | ${cite}\n- state: a.b.loading\n`;

test("an excerpt must be within 3 lines of its citation", () => {
  const dir = root();
  const check = (cite: string) => checkPlan(parsePlan(PLAN(cite)), "a.b", ["a.b.loading"], () => true, "plan", excerptNear(dir)).map((f) => f.id);
  assert.deepEqual(check('reference/rn/app/card.tsx:51 `format(date, "dd MMMM")`'), []);
  assert.deepEqual(check('reference/rn/app/card.tsx:52 `format(date,   "dd MMMM")`'), [], "whitespace collapsed");
  assert.deepEqual(check('reference/rn/app/card.tsx:40 `format(date, "dd MMMM")`'), ["plan-excerpt"]);
  assert.deepEqual(check("reference/rn/app/card.tsx:40"), [], "an excerpt is optional");
  assert.equal(parsePlan(PLAN("reference/rn/app/card.tsx:52 `dd MMMM`")).checkpoints[0].lines[0].kind, "behavior");
});

test("review lines carry their numbered code; a line reviewed clean isn't sent again", () => {
  const dir = root();
  const lines = reviewLines(dir, parsePlan(PLAN("reference/rn/app/card.tsx:52")));
  assert.equal(lines.length, 1);
  assert.match(lines[0].code, /^42: line 42\n/);
  assert.match(lines[0].code, /52: {3}const day = format/);
  const finding: Finding = { severity: "major", rule: "PLAN-WRONG", rn_ref: "reference/rn/app/card.tsx:52", locations: ["plans/a.b.md:4"], problem: "p", fix: "f" };
  const first = planReviewRound({ round: 0, reviewed: [], findings: [] }, lines, [finding], "plans/a.b.md");
  assert.deepEqual([first.status, first.state.reviewed], ["FAIL", []]);
  const second = planReviewRound(first.state, lines, [finding], "plans/a.b.md");
  assert.equal(second.status, "BLOCKED");
  const clean = planReviewRound(first.state, lines, [], "plans/a.b.md");
  assert.deepEqual([clean.status, clean.state.reviewed, clean.state.round], ["PASS", [lines[0].key], 0]);
  const unplaced = planReviewRound({ round: 0, reviewed: [], findings: [] }, lines, [{ ...finding, locations: ["reference/rn/app/card.tsx:52"] }], "plans/a.b.md");
  assert.deepEqual(unplaced.state.reviewed, [], "a finding on no plan line clears none");
});
