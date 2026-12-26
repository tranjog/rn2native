// rn2native status <feature>
//
// Where a feature stands, read from its branch rather than from anyone's memory (#45): each step's
// fact (the plan hash, the Port-Scaffold, Port-Tests and Port-Checkpoint commits, the RN captures, the PR),
// the next action and who takes it (an agent with its skill and input, or the owner with the exact
// command), and the feature's escalations. Read-only.

import { ghRun, hasRemote } from "./gh.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { checkpointTrailer } from "./checkpoint.ts";
import { approveAllCommand, readDecisions } from "./decision.ts";
import { latestRun } from "./gate.ts";
import { referenceDir } from "./journey.ts";
import { lockPath, planChecked, planPath, readLock, scopeKey } from "./lock.ts";
import { reachability } from "./entry.ts";
import { capturedCurrent } from "./reference.ts";
import { findFeature, loadManifest } from "./manifest.ts";
import { type Platform, featurePaths } from "./paths.ts";
import { type Checkpoint, appliesTo, checkpointsOf, isRepair } from "./plan.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { flowPath } from "./tests.ts";
import { ROOT, config, run } from "./util.ts";
import { branchFor, featureRoot } from "./worktree.ts";

const PLATFORMS: Platform[] = ["ios", "android"];

export type StepName = "plan" | "scaffold" | "tests" | "reference" | "port" | "pr";
export type Step = { step: StepName; checkpoint?: string; platform?: Platform; done: boolean; fact: string | null };
export type Next = { who: "agent" | "owner" | "none"; step: StepName | null; checkpoint?: string; platform?: Platform; skill?: string; input?: string; command: string | null; reason: string };

/** The facts a feature's steps are read from (the I/O half; see `nextAction`). */
export type Facts = {
  feature: string;
  accepted: boolean;
  planned: string | null;
  scaffolded: string | null;
  checkpoints: Array<{ name: string; platforms: Platform[]; repair: boolean }>;
  tested: Record<string, string | null>;
  flows: Record<string, boolean>;
  captured: Record<string, boolean>;
  committed: Record<string, string | null>;
  lastRun: string | null;
  pr: string | null;
  /** Whether the branch has commits its remote branch lacks (rn2native pr open pushes them). */
  unpushed?: boolean;
  /** The plan's bug decisions the owner hasn't approved yet: built as proposed, collected for the owner (#38). */
  pendingDecisions?: Array<{ id: string; proposed: string; behavior: string; ref: string }>;
  /** .rn2native/config.json `rn_reference_devices`: where a missing capture is made without the owner. */
  referenceDevices?: Partial<Record<Platform, string>>;
};

const agent = (step: StepName, skill: string, input: string, reason: string, extra: Partial<Next> = {}): Next => ({
  who: "agent",
  step,
  skill,
  input,
  command: `rn2native agent run --skill ${skill} --prompt "${input}"`,
  reason,
  ...extra,
});

/**
 * Every step in pipeline order (plan → scaffold → for each checkpoint, iOS then Android: tests →
 * reference → port → pr) with whether its fact exists, and the first one that doesn't.
 */
export const nextAction = (facts: Facts): { steps: Step[]; next: Next } => {
  const f = facts.feature;
  const steps: Step[] = [{ step: "plan", done: !!facts.planned, fact: facts.planned }];
  if (facts.planned) {
    steps.push({ step: "scaffold", done: !!facts.scaffolded, fact: facts.scaffolded });
    for (const cp of facts.checkpoints)
      for (const platform of cp.platforms) {
        const key = scopeKey(cp.name, platform);
        if (!cp.repair) steps.push({ step: "tests", checkpoint: cp.name, platform, done: !!facts.tested[key], fact: facts.tested[key] ?? null });
        if (facts.flows[key]) steps.push({ step: "reference", checkpoint: cp.name, platform, done: !!facts.captured[key], fact: facts.captured[key] ? "captured" : null });
        steps.push({ step: "port", checkpoint: cp.name, platform, done: !!facts.committed[key], fact: facts.committed[key] ?? null });
      }
    // Open (or accepted) and pushed: a repair checkpoint committed after the PR opened leaves the
    // branch ahead of its remote, and rn2native pr open pushes it to the open PR.
    steps.push({ step: "pr", done: (!!facts.pr || facts.accepted) && !facts.unpushed, fact: facts.pr ?? (facts.accepted ? "accepted in the manifest" : null) });
  }
  const todo = steps.find((s) => !s.done);
  // Accepted: done, unless its plan has steps left, such as a repair checkpoint from `rn2native pr feedback`
  // added after the PR opened (which marks the feature accepted on its branch).
  if (facts.accepted && (!facts.planned || !todo)) return { steps, next: { who: "none", step: null, command: null, reason: `${f} is accepted` } };
  if (!todo) return { steps, next: { who: "none", step: null, command: null, reason: `${f}'s PR is open: the owner reviews and merges it` } };
  const at = { checkpoint: todo.checkpoint, platform: todo.platform };
  const scope = `${f} ${todo.checkpoint} ${todo.platform}`;
  switch (todo.step) {
    case "plan":
      return { steps, next: agent("plan", "port-plan", f, "no checked plan") };
    case "scaffold":
      return { steps, next: agent("scaffold", "port-scaffold", `${f} both`, "no feature module") };
    case "tests":
      return { steps, next: agent("tests", "port-tests", scope, "no locked tests", at) };
    case "reference": {
      const device = facts.referenceDevices?.[todo.platform!] ?? null;
      return {
        steps,
        next: {
          who: device ? "agent" : "owner",
          step: "reference",
          ...at,
          command: `rn2native reference capture ${f} ${todo.checkpoint} --device ${device ?? `<${todo.platform} device with the RN E2E build>`}`,
          reason: device ? "the checkpoint flow has no RN capture: rn2native run captures it on the RN reference device" : "the checkpoint flow has no RN capture, and .rn2native/config.json names no RN reference device",
        },
      };
    }
    case "port":
      return { steps, next: agent("port", "port-implement", scope, "not committed", at) };
    case "pr":
      return {
        steps,
        next: facts.lastRun
          ? { who: "agent", step: "pr", command: `rn2native pr open ${facts.lastRun}`, reason: "every checkpoint is committed" }
          : { who: "owner", step: "pr", command: null, reason: "every checkpoint is committed, but no run record names the last one: open the PR from a checkpoint run id" },
      };
  }
};

// --- Facts from the branch ------------------------------------------------------------------

const git = (root: string, ...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 2 });

/**
 * Each `Port-` trailer line in HEAD's history, with the short commit that wrote it (the newest). The
 * trailers name their feature, and a merged feature's are on main, not only on its branch.
 */
const trailers = (root: string): Map<string, string> => {
  const found = new Map<string, string>();
  for (const entry of git(root, "log", "--grep=^Port-", "--format=%h%x00%B%x01", "HEAD").stdout.split("\x01")) {
    const [sha, body] = entry.trim().split("\x00");
    for (const line of (body ?? "").split("\n")) if (line.startsWith("Port-") && !found.has(line.trim())) found.set(line.trim(), sha);
  }
  return found;
};

/**
 * The flow a locked scope's journey runs: its lock's, or the checkpoint's flow file when that exists.
 * The file is one both platforms run, and the journey gate runs it whenever it exists, even when this
 * platform's lock didn't list it (the other platform's tests locked it). Null before the tests lock.
 */
export const checkpointFlow = (root: string, feature: string, checkpoint: string, locked: { flow?: string | null } | undefined): string | null => {
  if (!locked) return null;
  if (locked.flow) return locked.flow;
  return existsSync(join(root, flowPath(feature, checkpoint))) ? flowPath(feature, checkpoint) : null;
};


/** The feature PR from `gh pr list`'s output: an open PR that isn't a draft (an escalation's draft isn't the feature's PR). */
export const featurePrUrl = (listJson: string): string | null =>
  (JSON.parse(listJson || "[]") as Array<{ url: string; isDraft?: boolean }>).find((pr) => !pr.isDraft)?.url ?? null;

/** Whether HEAD has commits `origin/<branch>` lacks; false before the branch was ever pushed. */
const unpushed = (root: string, feature: string): boolean => {
  const remote = `refs/remotes/origin/${branchFor(feature)}`;
  if (git(root, "rev-parse", "--verify", "--quiet", remote).status !== 0) return false;
  return git(root, "merge-base", "--is-ancestor", "HEAD", remote).status !== 0;
};

const openPrUrl = (root: string, feature: string): string | null => {
  if (!hasRemote(root)) return null;
  const list = ghRun(["pr", "list", "--state", "open", "--head", branchFor(feature), "--json", "url,isDraft"], { cwd: root, timeoutMinutes: 2 });
  if (list.missing || list.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh pr list failed: ${list.stderr.trim() || "gh not found"}` });
  return featurePrUrl(list.stdout);
};

const escalations = (root: string, feature: string) => {
  const dir = join(root, "evidence/runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => join(dir, name, "escalation.json"))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")) as { feature: string; checkpoint?: string; platform?: string; reason?: string; note?: string; run_id?: string })
    .filter((e) => e.feature === feature)
    .map(({ run_id, checkpoint, platform, reason, note }) => ({ run_id, checkpoint, platform, reason, note }));
};

export const collectFacts = (root: string | null, feature: string, accepted: boolean): Facts => {
  const empty: Facts = { feature, accepted, planned: null, scaffolded: null, checkpoints: [], tested: {}, flows: {}, captured: {}, committed: {}, lastRun: null, pr: null };
  if (!root) return empty;
  const marks = trailers(root);
  const planned = planChecked(root, feature) ? (marks.get(`Port-Plan: ${feature}`) ?? planPath(feature)) : null;
  if (!planned) return { ...empty, pr: openPrUrl(root, feature) };
  const modules = PLATFORMS.every((p) => existsSync(join(root, featurePaths(feature, p).module)));
  const scaffolded = marks.get(`Port-Scaffold: ${feature}`) ?? (modules ? "module exists" : null);
  const lock = readLock(root, feature);
  const plan: Checkpoint[] = checkpointsOf(root, feature);
  const approved = readDecisions(root, feature);
  const pendingDecisions = plan
    .flatMap((cp) => cp.lines)
    .flatMap((l) => (l.kind === "decision" && !approved.has(l.id) ? [{ id: l.id, proposed: l.disposition, behavior: l.text, ref: l.ref }] : []));
  const facts: Facts = { ...empty, planned, scaffolded, pendingDecisions, pr: openPrUrl(root, feature) };
  for (const cp of plan) {
    const platforms = PLATFORMS.filter((p) => appliesTo(cp, p));
    facts.checkpoints.push({ name: cp.name, platforms, repair: isRepair(cp) });
    for (const platform of platforms) {
      const key = scopeKey(cp.name, platform);
      const locked = lock.tests[key];
      facts.tested[key] = locked ? (marks.get(`Port-Tests: ${feature}/${key}`) ?? lockPath(feature)) : null;
      const flow = checkpointFlow(root, feature, cp.name, locked);
      facts.flows[key] = !!flow;
      facts.captured[key] = !!flow && capturedCurrent(referenceDir(root, platform, { id: flow, feature, checkpoint: cp.name }), join(root, flow));
      facts.committed[key] = marks.get(checkpointTrailer(feature, cp.name, platform)) ?? null;
    }
  }
  const last = plan.at(-1);
  const lastPlatform = last ? [...PLATFORMS].reverse().find((p) => appliesTo(last, p)) : undefined;
  facts.lastRun = last && lastPlatform ? (latestRun(root, feature, last.name, lastPlatform)?.run_id ?? null) : null;
  facts.unpushed = unpushed(root, feature);
  return facts;
};

/** The feature's worktree (null before `plan start` makes it) and its facts. */
export const readState = (feature: string): { root: string | null; facts: Facts } => {
  const entry = findFeature(loadManifest(ROOT), feature);
  const accepted = PLATFORMS.every((p) => entry.status?.[p] === "accepted");
  let root: string | null = null;
  try {
    root = featureRoot(feature);
  } catch (error) {
    if (!(error instanceof Stop) || error.failure.id !== "worktree-missing") throw error;
  }
  return { root, facts: { ...collectFacts(root, feature, accepted), referenceDevices: config().rn_reference_devices ?? {} } };
};

export const status = (args: string[]): Result => {
  const [feature, ...rest] = args;
  if (!feature || rest.length) throw new UsageError("rn2native status <feature>");
  const { root, facts } = readState(feature);
  const { steps, next } = nextAction(facts);
  // Entry paths (#115): the states reached through screens other, unported features own.
  const entry = facts.accepted ? null : reachability(ROOT, feature, PLATFORMS);
  return result("status", "PASS", [], { feature, branch: branchFor(feature), worktree: root, steps, next, entry, pending_decisions: facts.pendingDecisions ?? [], approve_all: approveAllCommand(feature, facts.pendingDecisions ?? []), escalations: root ? escalations(root, feature) : [] });
};
