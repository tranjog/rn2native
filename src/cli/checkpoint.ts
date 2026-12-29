// rn2native checkpoint start <feature> <checkpoint> <platform> --device <id> (tooling-contract.md §2, §8).

import { ghRun, hasRemote } from "./gh.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { checkpointCommit } from "./commit.ts";
import { findFeature, loadManifest } from "./manifest.ts";
import { planPath, readLock, scopeKey } from "./lock.ts";
import { featurePaths, requireModule } from "./paths.ts";
import { appliesTo, checkpointsOf, isRepair, refsOf, writesFor } from "./plan.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { parseScope } from "./tests.ts";
import { config, parseArgs, run, stamp, writeArtifact } from "./util.ts";
import { branchFor } from "./worktree.ts";

/** The trailer `rn2native checkpoint commit` writes; a checkpoint is committed when the branch's history has it. */
export const checkpointTrailer = (feature: string, checkpoint: string, platform: string) => `Port-Checkpoint: ${feature}/${checkpoint}/${platform}`;

/** A later fix to a committed checkpoint (`checkpoint commit` on a committed scope); never counts as the checkpoint's commit. */
export const repairTrailer = (feature: string, checkpoint: string, platform: string) => `Port-Checkpoint-Repair: ${feature}/${checkpoint}/${platform}`;

/**
 * The whole history, not only main..HEAD: once the feature's PR is merged, its checkpoint commits are
 * on main, and a follow-up repair on the branch must still find them.
 */
export const isCommitted = (root: string, feature: string, checkpoint: string, platform: string) =>
  run("git", ["log", "--format=%B", "HEAD"], { cwd: root, timeoutMinutes: 2 }).stdout.includes(checkpointTrailer(feature, checkpoint, platform));

/** Open agent PRs (head branch feature/*) other than this feature's, from gh. */
export const openFeaturePrs = (root: string, feature: string): string[] => {
  if (!hasRemote(root)) return [];
  const list = ghRun(["pr", "list", "--state", "open", "--json", "headRefName", "--limit", "100"], { cwd: root, timeoutMinutes: 2 });
  if (list.missing || list.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh pr list failed: ${list.stderr.trim() || "gh not found"}` });
  return (JSON.parse(list.stdout) as Array<{ headRefName: string }>)
    .map((pr) => pr.headRefName)
    .filter((head) => head.startsWith("feature/") && head !== branchFor(feature));
};

/** Gate feedback for a scope, written by gates and `rn2native pr feedback` (empty until those run). */
const feedbackFor = (root: string, feature: string, checkpoint: string, platform: string): unknown[] => {
  const path = join(root, "evidence/.rn2native/feedback", `${feature}__${checkpoint}__${platform}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
};

export const checkpointStart = (args: string[]): Result => {
  const usage = "rn2native checkpoint start <feature> <checkpoint> <ios|android> --device <id>";
  const { options, positional } = parseArgs(args, ["device"]);
  if (!options.device) throw new UsageError(usage);
  const scope = parseScope(positional, usage);
  const { feature, checkpoint, platform, root } = scope;
  const lock = readLock(root, feature);
  const plan = checkpointsOf(root, feature);
  const current = plan.find((c) => c.name === checkpoint)!;
  if (!appliesTo(current, platform)) throw new Stop("BLOCKED", { id: "checkpoint-not-for-platform", message: `${checkpoint} has no work on ${platform}` });
  // Repair checkpoints (rn2native pr feedback) have no tests of their own; the locked ones still run.
  if (!isRepair(current) && !lock.tests[scopeKey(checkpoint, platform)])
    throw new Stop("BLOCKED", { id: "tests-unlocked", message: `tests for ${checkpoint} on ${platform} aren't locked: follow port-tests first` });
  const order = plan.filter((c) => appliesTo(c, platform)).map((c) => c.name);
  const previous = order[order.indexOf(checkpoint) - 1];
  if (previous && !isCommitted(root, feature, previous, platform))
    throw new Stop("BLOCKED", { id: "previous-uncommitted", message: `${previous} isn't committed on ${platform} yet; checkpoints go in plan order` });
  const others = openFeaturePrs(root, feature);
  if (others.length >= config().pr_wip_limit)
    throw new Stop("BLOCKED", { id: "pr-wip-limit", message: `${others.length} other feature PRs are open (${others.join(", ")}); the limit is ${config().pr_wip_limit}` });

  const paths = requireModule(root, feature, platform);
  const manifest = loadManifest(root);
  const entry = findFeature(manifest, feature);
  const cp = checkpointsOf(root, feature).find((c) => c.name === checkpoint)!;
  const refs = refsOf(cp);
  const granted = writesFor(cp, platform);
  const locked = Object.entries(lock.tests)
    .filter(([key]) => key.endsWith(`/${platform}`))
    .flatMap(([, t]) => Object.keys(t.files));
  const runId = `${feature}-${checkpoint}-${platform}-${stamp()}`;
  const data = {
    worktree: root,
    branch: branchFor(feature),
    device: options.device,
    read: [...new Set([planPath(feature), ...locked, ...refs, ...entry.rn_sources, `docs/architecture-${platform}.md`, "AGENTS.md", `${platform}/AGENTS.md`, paths.module, ...granted])],
    // The implementer changes the feature module, plus what the checkpoint's `writes` lines grant
    // (plan check vets them): tests are locked, and other build scripts, dependencies and shared
    // code are architecture changes (escalate).
    write: [paths.module, paths.snapshots, ...granted],
    feedback: feedbackFor(root, feature, checkpoint, platform),
    risk: entry.risk,
  };
  writeArtifact(join(root, "evidence/runs", runId, "run.json"), JSON.stringify({ run_id: runId, kind: "checkpoint", feature, checkpoint, platform, ...data, started_at: new Date().toISOString() }, null, 2));
  return result("checkpoint start", "PASS", [], data, { run_id: runId });
};

export const checkpoint = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "start") return checkpointStart(rest);
  if (sub === "commit") return checkpointCommit(rest);
  throw new UsageError("rn2native checkpoint start <feature> <checkpoint> <ios|android> --device <id> | rn2native checkpoint commit <run-id>");
};

export { featurePaths };
