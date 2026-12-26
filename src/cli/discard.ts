// rn2native plan discard <feature>
//
// Throws a feature's unpublished work away so `rn2native plan start` starts clean (#41): the worktree
// (its reference export made writable first, since git can't remove a read-only tree), git's record
// of it, the branch `feature/<feature>`, and the feature's no_progress and run records in the main
// checkout. Refused once the work is public: the branch on origin, or an open PR. Owner-run, at a
// terminal, like `tests relock`.

import { ghRun, hasRemote } from "./gh.ts";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { HANDOFF_ENV } from "./handoff.ts";
import { findFeature, loadManifest } from "./manifest.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, run } from "./util.ts";
import { branchFor, makeWritable, mainRoot } from "./worktree.ts";

const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, timeoutMinutes: 5 });

/** no_progress keys (util.ts recordProgress callers) that belong to `feature`, not to a longer id it prefixes. */
export const featureProgress = (names: string[], feature: string, others: string[]): string[] => {
  const longer = others.filter((other) => other !== feature && other.startsWith(`${feature}-`));
  const mine = (key: string) => key === `plan-check-${feature}` || [`scaffold-verify-${feature}-`, `gate-${feature}-`].some((prefix) => key.startsWith(prefix));
  const theirs = (key: string) => longer.some((other) => [`plan-check-${other}`, `scaffold-verify-${other}-`, `gate-${other}-`].some((prefix) => key.startsWith(prefix)));
  return names.filter((name) => name.endsWith(".json")).filter((name) => mine(name.slice(0, -5)) && !theirs(name.slice(0, -5)));
};

export type Published = { pushed: boolean; prOpen: boolean };

/** Removes the feature's local work from the checkout at `main`; returns what it removed. */
export const discardFeature = (main: string, feature: string, others: string[]): string[] => {
  const removed: string[] = [];
  const path = join(main, ".worktrees", feature);
  if (existsSync(path)) {
    if (existsSync(join(path, "reference/rn"))) makeWritable(join(path, "reference/rn"));
    if (git(main, "worktree", "remove", "--force", path).status !== 0) rmSync(path, { recursive: true, force: true });
    removed.push(`.worktrees/${feature}`);
  }
  git(main, "worktree", "prune");
  const branch = branchFor(feature);
  if (git(main, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).status === 0) {
    const deleted = git(main, "branch", "-D", branch);
    if (deleted.status !== 0) throw new Stop("INFRA", { id: "branch-delete-failed", message: deleted.stderr.trim() || `git branch -D ${branch} failed` });
    removed.push(`branch ${branch}`);
  }
  const progress = join(main, "evidence/.rn2native/progress");
  if (existsSync(progress))
    for (const name of featureProgress(readdirSync(progress), feature, others)) {
      rmSync(join(progress, name));
      removed.push(`evidence/.rn2native/progress/${name}`);
    }
  const runs = join(main, "evidence/runs");
  if (existsSync(runs))
    for (const name of readdirSync(runs)) {
      const record = join(runs, name, "run.json");
      if (existsSync(record) && (JSON.parse(readFileSync(record, "utf8")) as { feature?: string }).feature === feature) {
        rmSync(join(runs, name), { recursive: true, force: true });
        removed.push(`evidence/runs/${name}`);
      }
    }
  return removed;
};

const published = (main: string, feature: string): Published => {
  const branch = branchFor(feature);
  if (!hasRemote(main)) return { pushed: false, prOpen: false };
  const remote = git(main, "ls-remote", "--exit-code", "--heads", "origin", branch);
  if (remote.status !== 0 && remote.status !== 2) throw new Stop("INFRA", { id: "remote-unreachable", message: remote.stderr.trim() || "git ls-remote origin failed" });
  const prs = ghRun(["pr", "list", "--head", branch, "--state", "open", "--json", "number"], { cwd: main, timeoutMinutes: 2 });
  if (prs.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: prs.stderr.trim() || "gh pr list failed" });
  return { pushed: remote.status === 0, prOpen: (JSON.parse(prs.stdout || "[]") as unknown[]).length > 0 };
};

const ownerAtTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env[HANDOFF_ENV];

export const planDiscard = (feature: string, tty = ownerAtTTY()): Result => {
  if (!feature) throw new UsageError("rn2native plan discard <feature>");
  if (!tty) throw new Stop("BLOCKED", { id: "owner-only", message: "rn2native plan discard deletes a feature's work: the owner runs it at a terminal" });
  const manifest = loadManifest(ROOT);
  findFeature(manifest, feature);
  const main = mainRoot();
  if (ROOT.startsWith(join(main, ".worktrees", feature)))
    throw new Stop("BLOCKED", { id: "inside-worktree", message: `run it from the main checkout, not from ${feature}'s worktree` });
  const state = published(main, feature);
  if (state.prOpen) throw new Stop("BLOCKED", { id: "pr-open", message: `${branchFor(feature)} has an open PR: close it first, or keep the work` });
  if (state.pushed) throw new Stop("BLOCKED", { id: "branch-pushed", message: `${branchFor(feature)} is on origin: delete it there first if the work is to go` });
  const removed = discardFeature(main, feature, manifest.features.map((f) => f.feature));
  return result("plan discard", "PASS", [], { feature, removed });
};
