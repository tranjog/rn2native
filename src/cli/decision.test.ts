// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { approveProposed, checkDecisions, decision, decisionsTampered, parseDecisions, renderDecisions } from "./decision.ts";

test("approved decisions round-trip in bug order", () => {
  const text = "# note\na.b-bug-10 | fix | Show Day 1 | 2026-11-20\na.b-bug-2 | keep | Placeholder card stays | 2026-11-19\n";
  const approved = parseDecisions(text);
  assert.equal(approved.get("a.b-bug-2")?.disposition, "keep");
  assert.deepEqual(renderDecisions(approved).split("\n").slice(1, 3), ["a.b-bug-2 | keep | Placeholder card stays | 2026-11-19", "a.b-bug-10 | fix | Show Day 1 | 2026-11-20"]);
  assert.throws(() => parseDecisions("a.b-bug-1 | maybe | x | 2026-11-20"), /not a decision line/);
});

test("a plan decision must match the owner's; a new one is pending with the command", () => {
  const approved = parseDecisions("a.b-bug-1 | keep | Placeholder stays | 2026-11-19\n");
  const { mismatched, pending } = checkDecisions(
    "a.b",
    [
      { id: "a.b-bug-1", disposition: "fix", text: "New card", ref: "reference/rn/app/x.tsx:1" },
      { id: "a.b-bug-2", disposition: "fix", text: "Day 1", ref: "reference/rn/app/y.tsx:2" },
    ],
    approved,
  );
  assert.match(mismatched[0].message, /fix in the plan but the owner approved keep/);
  assert.deepEqual(pending.map((p) => p.id), ["a.b-bug-2"]);
  assert.match(pending[0].command, /^rn2native decision approve a\.b a\.b-bug-2 keep\|fix --note/);
  assert.deepEqual(checkDecisions("a.b", [{ id: "a.b-bug-1", disposition: "keep", text: "x", ref: "r" }], approved), { mismatched: [], pending: [] });
});

test("the decisions file may change only in Port-Decision commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-decisions-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "main");
  const base = git("rev-parse", "HEAD").trim();
  mkdirSync(join(dir, "plans"));
  writeFileSync(join(dir, "plans/a.b.decisions"), "a.b-bug-1 | keep | x | 2026-11-20\n");
  git("add", ".");
  git("commit", "-q", "-m", "decision: a.b-bug-1 keep", "-m", "Port-Decision: a.b/a.b-bug-1");
  assert.equal(decisionsTampered(dir, "a.b", base), false);
  writeFileSync(join(dir, "plans/a.b.decisions"), "a.b-bug-1 | fix | x | 2026-11-20\n");
  assert.equal(decisionsTampered(dir, "a.b", base), true, "uncommitted");
  git("commit", "-q", "-am", "plan: flip it");
  assert.equal(decisionsTampered(dir, "a.b", base), true, "a commit without the trailer");
});

test("approving is the owner's, at a terminal, with a one-line note", () => {
  assert.throws(() => decision(["approve", "a.b", "a.b-bug-1", "keep", "--note", "ok"], false), /owner's: run it in a terminal/);
  assert.throws(() => decision(["approve", "a.b", "a.b-bug-1", "maybe", "--note", "ok"], false), /decision approve/);
  assert.throws(() => decision(["approve", "a.b", "c.d-bug-1", "keep", "--note", "ok"], false), /a\.b-bug-<n>/);
  assert.throws(() => decision(["approve", "a.b", "a.b-bug-1", "keep", "--note", "a | b"], false), /one line without \|/);
});

test("--all-proposed approves each pending decision as proposed and leaves approved ones alone", () => {
  const approved = parseDecisions("a.b-bug-1 | keep | Owner kept it | 2026-11-19\n");
  const proposed = [
    { id: "a.b-bug-1", disposition: "fix" as const, text: "x", ref: "r:1" },
    { id: "a.b-bug-2", disposition: "fix" as const, text: "y", ref: "r:2" },
    { id: "a.b-bug-3", disposition: "keep" as const, text: "z", ref: "r:3" },
  ];
  assert.deepEqual(approveProposed(proposed, approved, "agree", "2026-11-20"), ["a.b-bug-2", "a.b-bug-3"]);
  assert.deepEqual(renderDecisions(approved).split("\n").slice(1, 4), [
    "a.b-bug-1 | keep | Owner kept it | 2026-11-19",
    "a.b-bug-2 | fix | agree | 2026-11-20",
    "a.b-bug-3 | keep | agree | 2026-11-20",
  ]);
  assert.deepEqual(approveProposed(proposed, approved, "again", "2026-11-21"), []);
});

test("--all-proposed is the owner's too, with one feature and a note", () => {
  assert.throws(() => decision(["approve", "a.b", "--all-proposed", "--note", "agree"], false), /owner's: run it in a terminal/);
  assert.throws(() => decision(["approve", "a.b", "--all-proposed"], false), /--all-proposed --note/);
  assert.throws(() => decision(["approve", "a.b", "a.b-bug-1", "--all-proposed", "--note", "ok"], false), /--all-proposed --note/);
});
