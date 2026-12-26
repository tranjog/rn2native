// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discardFeature, featureProgress, planDiscard } from "./discard.ts";

test("a feature's progress records, but not a longer feature id's", () => {
  const names = ["plan-check-a.b.json", "gate-a.b-skeleton-ios.json", "scaffold-verify-a.b-ios.json", "gate-a.b-x-skeleton-ios.json", "plan-check-a.bc.json", "notes.txt"];
  assert.deepEqual(featureProgress(names, "a.b", ["a.b", "a.b-x", "a.bc"]), ["plan-check-a.b.json", "gate-a.b-skeleton-ios.json", "scaffold-verify-a.b-ios.json"]);
});

test("discard removes the worktree with its read-only export, the branch and the records", () => {
  const main = mkdtempSync(join(tmpdir(), "discard-"));
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "start");
  const tree = join(main, ".worktrees/a.b");
  git(main, "worktree", "add", "-q", "-b", "feature/a.b", tree, "main");
  mkdirSync(join(tree, "reference/rn/bin"), { recursive: true });
  writeFileSync(join(tree, "reference/rn/bin/e2e"), "");
  chmodSync(join(tree, "reference/rn/bin"), 0o555);
  chmodSync(join(tree, "reference/rn"), 0o555);
  mkdirSync(join(main, "evidence/.rn2native/progress"), { recursive: true });
  writeFileSync(join(main, "evidence/.rn2native/progress/plan-check-a.b.json"), "[]");
  writeFileSync(join(main, "evidence/.rn2native/progress/plan-check-c.d.json"), "[]");
  mkdirSync(join(main, "evidence/runs/a.b-plan-1"), { recursive: true });
  writeFileSync(join(main, "evidence/runs/a.b-plan-1/run.json"), JSON.stringify({ feature: "a.b" }));
  const removed = discardFeature(main, "a.b", ["a.b", "c.d"]);
  assert.deepEqual(removed, [".worktrees/a.b", "branch feature/a.b", "evidence/.rn2native/progress/plan-check-a.b.json", "evidence/runs/a.b-plan-1"]);
  assert.equal(existsSync(tree), false);
  assert.equal(git(main, "worktree", "list").stdout.trim().split("\n").length, 1);
  assert.equal(existsSync(join(main, "evidence/.rn2native/progress/plan-check-c.d.json")), true);
  assert.deepEqual(discardFeature(main, "a.b", ["a.b"]), [], "a second discard has nothing left");
});

test("discard is the owner's, at a terminal", () => {
  assert.throws(() => planDiscard("timeline.index", false), /owner runs it at a terminal/);
});
