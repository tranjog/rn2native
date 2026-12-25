import assert from "node:assert/strict";
import { test } from "node:test";

import type { TestLock } from "./lock.ts";
import { testReviewLines } from "./pr.ts";
import type { Finding } from "./review.ts";
import { TEST_RULES, reviewHash, reviewRound } from "./testreview.ts";
import { validateReview } from "./review.ts";

const finding: Finding = { severity: "minor", rule: "TEST-MISLEADING", rn_ref: null, locations: ["ios/Modules/Tests/X.swift:12"], problem: "the comment says the load never completes; it fails at once", fix: "say it fails" };

test("first-round findings fail the check; findings in the second review are accepted", () => {
  const first = reviewRound(undefined, "h1", [finding]);
  assert.deepEqual([first.pass, first.state.round], [false, 1]);
  const second = reviewRound(first.state, "h2", [finding]);
  assert.deepEqual([second.pass, second.state.round, second.state.findings.length], [true, 2, 1]);
  assert.equal(reviewRound(undefined, "h1", []).pass, true, "a clean first review passes");
  assert.notEqual(reviewHash({ a: "1" }), reviewHash({ a: "2" }));
});

test("a test finding must cite one of the test rules", () => {
  const rules = new Set(Object.keys(TEST_RULES));
  assert.deepEqual(validateReview({ schema: "rn2native-review/1", findings: [finding] }, rules, () => false).errors, []);
  const uncited = validateReview({ schema: "rn2native-review/1", findings: [{ ...finding, rule: "IOS-ARCH-001" }] }, rules, () => false);
  assert.equal(uncited.errors.length, 1);
});

test("the PR body lists accepted findings and scopes locked before the review existed", () => {
  const base = { files: {}, tests: [], flow: null, locked_at: "2026-11-15T10:00:00Z" };
  const tests: Record<string, TestLock> = {
    "skeleton/ios": base,
    "skeleton/android": { ...base, review: { rounds: 2, findings: [{ severity: "minor", rule: "TEST-MISLEADING", problem: "misleading comment", locations: ["a.kt:3"] }] } },
    "header/ios": { ...base, review: { rounds: 1, findings: [] } },
  };
  const lines = testReviewLines(tests).join("\n");
  assert.match(lines, /- \[ \] `skeleton\/android` \(minor, TEST-MISLEADING\): misleading comment \(a\.kt:3\)/);
  assert.match(lines, /Locked before the test review existed: `skeleton\/ios`/);
  assert.deepEqual(testReviewLines({ "header/ios": tests["header/ios"] }), ["No open findings."]);
});
