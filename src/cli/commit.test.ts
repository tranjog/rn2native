import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isCommitted } from "./checkpoint.ts";
import { commitMessage, renderSummary } from "./commit.ts";
import type { RunRecord } from "./gate.ts";
import { reviewBase } from "./review.ts";
import { withoutRepoVars } from "./util.ts";

test("a repair commit has its own subject and trailer", () => {
  assert.deepEqual(commitMessage("timeline.index", "daily-flow-card", "ios", false), {
    subject: "checkpoint: timeline.index daily-flow-card ios",
    trailer: "Port-Checkpoint: timeline.index/daily-flow-card/ios",
  });
  assert.deepEqual(commitMessage("timeline.index", "daily-flow-card", "ios", true), {
    subject: "checkpoint repair: timeline.index daily-flow-card ios",
    trailer: "Port-Checkpoint-Repair: timeline.index/daily-flow-card/ios",
  });
});

test("a repair's summary says it is one", () => {
  const run = { run_id: "r", feature: "f", checkpoint: "c", platform: "ios", device: "d", started_at: "t" } as unknown as RunRecord;
  const input = { run, head: "0123456789abcdef", planSha: null, history: [], last: null, decisions: [], escalation: null };
  assert.ok(renderSummary({ ...input, repair: true }).includes("**Repair** of the committed checkpoint"));
  assert.ok(!renderSummary(input).includes("Repair"));
});

test("a repair never counts as the checkpoint's commit, and is a review base like one", () => {
  const env = withoutRepoVars(process.env);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8", env }).trim();
  const root = mkdtempSync(join(tmpdir(), "rn2native-repair-"));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a"), "0\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "feature/f");
  const commit = (n: string, subject: string, trailer: string) => {
    writeFileSync(join(root, "a"), `${n}\n`);
    git(root, "commit", "-q", "-am", `${subject}\n\n${trailer}`);
    return git(root, "rev-parse", "HEAD");
  };
  commit("1", "repair only", "Port-Checkpoint-Repair: f/c/ios");
  assert.equal(isCommitted(root, "f", "c", "ios"), false);
  const first = commit("2", "checkpoint", "Port-Checkpoint: f/c/ios");
  assert.equal(isCommitted(root, "f", "c", "ios"), true);
  assert.equal(reviewBase(root, "f", "ios"), first);
  const repair = commit("3", "checkpoint repair", "Port-Checkpoint-Repair: f/c/ios");
  assert.equal(reviewBase(root, "f", "ios"), repair);
  assert.notEqual(reviewBase(root, "f", "android"), repair);
  // The feature's PR merged: main holds its checkpoints, and a follow-up repair still finds them.
  git(root, "checkout", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", "merge", "feature/f");
  git(root, "checkout", "-q", "feature/f");
  git(root, "merge", "-q", "--ff-only", "main");
  assert.equal(isCommitted(root, "f", "c", "ios"), true);
});

test("after a sync, the review base is the checkpoint with main merged in", () => {
  const env = withoutRepoVars(process.env);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8", env }).trim();
  const root = mkdtempSync(join(tmpdir(), "rn2native-sync-"));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a"), "0\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "feature/f");
  writeFileSync(join(root, "a"), "feature\n");
  git(root, "commit", "-q", "-am", "checkpoint\n\nPort-Checkpoint: f/c/ios");
  const checkpoint = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "main");
  writeFileSync(join(root, "foundation"), "main's\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "foundation");
  git(root, "checkout", "-q", "feature/f");
  git(root, "merge", "-q", "--no-edit", "main");
  // The port's work after the sync.
  writeFileSync(join(root, "a"), "port\n");
  const base = reviewBase(root, "f", "ios");
  assert.notEqual(base, checkpoint);
  const diff = git(root, "diff", "--name-only", base);
  assert.equal(diff, "a", "main's foundation isn't in the checkpoint's diff");
  assert.equal(git(root, "diff", "--name-only", checkpoint).split("\n").sort().join(","), "a,foundation");
});
