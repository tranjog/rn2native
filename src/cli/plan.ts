// rn2native plan start|check (tooling-contract.md §2, plan format §4).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { planDiscard } from "./discard.ts";
import { type Manifest, findFeature, flowsFor, liveStates, loadManifest } from "./manifest.ts";
import { fileHash, planChecked, planPath, readLock, writeLock } from "./lock.ts";
import { approveAllCommand, checkDecisions, decisionsPath, decisionsTampered, readDecisions } from "./decision.ts";
import { reviewPlan } from "./planreview.ts";
import { type Failure, type Result, UsageError, result } from "./result.ts";
import { ROOT, branchBase, parseArgs, recordProgress, run, stamp } from "./util.ts";
import { PROTECTED, otherFeature, recordRun } from "./gate.ts";
import { branchFor, ensureWorktree, featureRoot } from "./worktree.ts";
import { withRepoLock } from "./repolock.ts";

export type PlanLine =
  | { kind: "behavior" | "edge"; text: string; ref: string; excerpt?: string; line: number }
  | { kind: "state"; state: string; line: number }
  | { kind: "decision"; id: string; disposition: "fix" | "keep"; text: string; ref: string; excerpt?: string; line: number }
  | { kind: "feedback"; platforms: "ios" | "android" | "both"; id: string; text: string; line: number }
  /** The checkpoint's behavior was built by an earlier checkpoint (`by`): its new tests may pass on the stub. */
  | { kind: "covered"; by: string; text: string; line: number }
  /** Paths outside the feature module the checkpoint's port may change (`checkpoint start` adds them to `write`). */
  | { kind: "writes"; paths: string[]; text: string; line: number }
  /** Operations a `fix` decision (`decision`) says are sent once where RN repeats them: the journey compares them once. */
  | { kind: "dedupes"; decision: string; operations: string[]; line: number }
  | { kind: "empty-is-absent"; decision: string; variables: string[]; line: number }
  /** Probe state paths a `fix` decision (`decision`) changes from RN's: the journey leaves them out of the state diff. */
  | { kind: "differs"; decision: string; paths: string[]; line: number };

export type Checkpoint = { name: string; line: number; lines: PlanLine[] };
export type Plan = { feature: string | null; checkpoints: Checkpoint[]; errors: Failure[] };

const REF = /^reference\/rn\/\S+:\d+$/;
/** A checkpoint name is its scope id: 2–6 lowercase words joined by hyphens, or `skeleton`. */
export const CHECKPOINT = /^[a-z0-9]+(?:-[a-z0-9]+){1,5}$/;

/** Parses §4's format, collecting format errors with their line numbers. */
export const parsePlan = (text: string, file = "plan"): Plan => {
  const errors: Failure[] = [];
  const checkpoints: Checkpoint[] = [];
  let feature: string | null = null;
  const fail = (line: number, message: string) => errors.push({ id: "plan-format", message, file, line });
  text.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const content = raw.trimEnd();
    if (!content) return;
    let m: RegExpMatchArray | null;
    if ((m = content.match(/^# (\S+)$/))) {
      if (feature !== null || checkpoints.length) fail(line, "only one `# <feature>` heading, at the top");
      feature = m[1];
    } else if ((m = content.match(/^## (.+)$/))) {
      checkpoints.push({ name: m[1].trim(), line, lines: [] });
    } else if ((m = content.match(/^- (behavior|edge): (.+?) \| (\S+)(?: `([^`]+)`)?$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      if (!REF.test(m[3])) fail(line, `"${m[3]}" isn't a reference/rn/<path>:<line> reference`);
      checkpoints.at(-1)!.lines.push({ kind: m[1] as "behavior" | "edge", text: m[2], ref: m[3], ...(m[4] ? { excerpt: m[4] } : {}), line });
    } else if ((m = content.match(/^- state: (\S+)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "state", state: m[1], line });
    } else if ((m = content.match(/^- decision: (\S+) \| (fix|keep) \| (.+?) \| (\S+)(?: `([^`]+)`)?$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      if (!REF.test(m[4])) fail(line, `"${m[4]}" isn't a reference/rn/<path>:<line> reference`);
      checkpoints.at(-1)!.lines.push({ kind: "decision", id: m[1], disposition: m[2] as "fix" | "keep", text: m[3], ref: m[4], ...(m[5] ? { excerpt: m[5] } : {}), line });
    } else if ((m = content.match(/^- covered: (\S+) \| (.+)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "covered", by: m[1], text: m[2], line });
    } else if ((m = content.match(/^- dedupes: (\S+) \| ([A-Za-z][\w]*(?:, [A-Za-z][\w]*)*)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "dedupes", decision: m[1], operations: m[2].split(", "), line });
    } else if ((m = content.match(/^- empty-is-absent: (\S+) \| ([A-Za-z]\w*\.[A-Za-z]\w*(?:, [A-Za-z]\w*\.[A-Za-z]\w*)*)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "empty-is-absent", decision: m[1], variables: m[2].split(", "), line });
    } else if ((m = content.match(/^- differs: (\S+) \| ([a-z]\w*(?:\.\w+)+(?:, [a-z]\w*(?:\.\w+)+)*)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "differs", decision: m[1], paths: m[2].split(", "), line });
    } else if ((m = content.match(/^- writes: (\S+(?: \S+)*) \| (.+)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "writes", paths: m[1].split(" "), text: m[2], line });
    } else if ((m = content.match(/^- feedback: (ios|android|both) \| (\d+#\d+) \| (.+)$/))) {
      if (!checkpoints.length) return fail(line, "a line before the first `## <checkpoint>`");
      checkpoints.at(-1)!.lines.push({ kind: "feedback", platforms: m[1] as "ios" | "android" | "both", id: m[2], text: m[3], line });
    } else {
      fail(line, "not a §4 plan line: `- behavior|edge: <text> | <ref>`, `- state: <id>`, `- decision: <id> | fix|keep | <text> | <ref>`, `- covered: <earlier checkpoint> | <why>`, `- writes: <path> [<path>…] | <why>`, `- dedupes: <decision id> | <Op>[, <Op>…]`, `- empty-is-absent: <decision id> | <Op>.<variable>[, …]` or `- differs: <decision id> | <state.path>[, …]`");
    }
  });
  return { feature, checkpoints, errors };
};

/** The `reference/rn` path:line a line cites, or null for a line without one. */
export const planLineRef = (line: PlanLine): string | null => (line.kind === "behavior" || line.kind === "edge" || line.kind === "decision" ? line.ref : null);

/** Lines `ref`'s line ±`around` of its file, numbered, or null when the file or line doesn't exist. */
export const codeAround = (root: string, ref: string, around: number): { from: number; lines: string[] } | null => {
  const [path, line] = [ref.slice(0, ref.lastIndexOf(":")), Number(ref.slice(ref.lastIndexOf(":") + 1))];
  const full = join(root, path);
  if (!existsSync(full)) return null;
  const all = readFileSync(full, "utf8").split("\n");
  if (line < 1 || line > all.length) return null;
  const from = Math.max(1, line - around);
  return { from, lines: all.slice(from - 1, line + around) };
};

/**
 * Whether a line's backticked excerpt is in its cited code, within 3 lines of the cited line
 * (whitespace collapsed), so an off-by-N citation fails `plan check` (#37).
 */
export const excerptNear = (root: string) => (ref: string, excerpt: string): boolean => {
  const code = codeAround(root, ref, 3);
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  return !!code && squash(code.lines.join(" ")).includes(squash(excerpt));
};

/**
 * The plan with each citation whose excerpt moved pointed at its new line: when \`reference/rn\` is
 * re-pinned, code above a cited line shifts it. The excerpt is the anchor, so a citation moves only when
 * its excerpt is no longer within 3 lines of the cited line and is on exactly one line of the same file;
 * anything else is left for the check to report.
 */
export const reanchor = (root: string, text: string, file = "plan"): { text: string; moved: Array<{ from: string; to: string }> } => {
  const near = excerptNear(root);
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const lines = text.split("\n");
  const moved: Array<{ from: string; to: string }> = [];
  for (const line of parsePlan(text, file).checkpoints.flatMap((cp) => cp.lines)) {
    if (!("excerpt" in line) || !line.excerpt || !("ref" in line) || !REF.test(line.ref) || near(line.ref, line.excerpt)) continue;
    const path = line.ref.slice(0, line.ref.lastIndexOf(":"));
    let code: string[];
    try {
      code = readFileSync(join(root, path), "utf8").split("\n");
    } catch {
      continue;
    }
    const hits = code.flatMap((source, index) => (squash(source).includes(squash(line.excerpt!)) ? [index + 1] : []));
    if (hits.length !== 1) continue;
    const to = `${path}:${hits[0]}`;
    const at = line.line - 1;
    if (!lines[at]?.includes(line.ref)) continue;
    lines[at] = lines[at].replace(line.ref, to);
    moved.push({ from: line.ref, to });
  }
  return { text: lines.join("\n"), moved };
};

/** True when `ref` (reference/rn/<path>:<line>) names an existing file and a line inside it. */
export const refExists = (root: string) => (ref: string) => {
  const [path, line] = [ref.slice(0, ref.lastIndexOf(":")), Number(ref.slice(ref.lastIndexOf(":") + 1))];
  const full = join(root, path);
  if (!existsSync(full)) return false;
  try {
    return line >= 1 && line <= readFileSync(full, "utf8").split("\n").length;
  } catch {
    return false;
  }
};

/**
 * Another feature's main sources (its iOS module or its Android `src/main`), never its tests,
 * snapshots or build script: what a `writes` line may grant when a checkpoint wires state another
 * feature sets, as RN's screens share one store (the flow a card tap selects, which the next
 * screen reads). That feature's locked tests stay its own, and `rn2native ci` runs them on the PR.
 */
export const otherFeatureSource = (path: string, feature: string): boolean =>
  otherFeature(path, feature) && /^(ios\/Modules\/Sources\/Features\/[^/]+\/|android\/feature\/[^/]+\/src\/main\/)./.test(path);

/**
 * Why a `writes` path can't be granted, or null: it must be in ios/ or android/, outside every
 * protected path (gate.ts PROTECTED), and in no other feature's module except its main sources
 * (otherFeatureSource).
 */
export const writesProblem = (path: string, feature: string): string | null => {
  if (!/^(ios|android)\/./.test(path) || path.split("/").some((part) => part === ".." || part === ".")) return "isn't a path in ios/ or android/";
  if (PROTECTED.some((rule) => rule.test(path))) return "is a protected path";
  if (otherFeature(path, feature) && !otherFeatureSource(path, feature)) return "belongs to another feature (only its main sources can be granted)";
  return null;
};

/** Every path the plan's `writes` lines grant, on either platform; none without a plan. */
export const grantedWrites = (root: string, feature: string): Set<string> =>
  existsSync(join(root, planPath(feature)))
    ? new Set(checkpointsOf(root, feature).flatMap((cp) => cp.lines.flatMap((l) => (l.kind === "writes" ? l.paths : []))))
    : new Set();

/**
 * The operations the journey compares once: those of every `dedupes` line whose decision the owner
 * approved as `fix` (plans/<feature>.decisions). A proposed decision changes nothing yet.
 */
export const dedupedOperations = (root: string, feature: string): string[] => {
  const approved = readDecisions(root, feature);
  return [
    ...new Set(
      checkpointsOf(root, feature)
        .flatMap((cp) => cp.lines)
        .flatMap((l) => (l.kind === "dedupes" && approved.get(l.decision)?.disposition === "fix" ? l.operations : [])),
    ),
  ].sort();
};

/**
 * The probe state paths the journey leaves out of the state diff: those of every `differs` line
 * whose decision the owner approved as `fix`, the behavior that intentionally differs from RN's
 * (parity-evaluation.md §3.3, fixed bugs). A proposed decision changes nothing yet.
 */
export const differingStatePaths = (root: string, feature: string): string[] => {
  const approved = readDecisions(root, feature);
  return [
    ...new Set(
      checkpointsOf(root, feature)
        .flatMap((cp) => cp.lines)
        .flatMap((l) => (l.kind === "differs" && approved.get(l.decision)?.disposition === "fix" ? l.paths : [])),
    ),
  ].sort();
};

/**
 * The request variables the journey compares as absent when empty (`Op.variable`): those of every
 * `empty-is-absent` line whose decision the owner approved as `fix`, where native sends "" for a
 * value RN leaves out of the request.
 */
export const emptyAbsentVariables = (root: string, feature: string): string[] => {
  const approved = readDecisions(root, feature);
  return [
    ...new Set(
      checkpointsOf(root, feature)
        .flatMap((cp) => cp.lines)
        .flatMap((l) => (l.kind === "empty-is-absent" && approved.get(l.decision)?.disposition === "fix" ? l.variables : [])),
    ),
  ].sort();
};

/** The paths a checkpoint's `writes` lines grant on a platform. */
export const writesFor = (cp: Checkpoint, platform: "ios" | "android"): string[] =>
  cp.lines.flatMap((l) => (l.kind === "writes" ? l.paths : [])).filter((path) => path.startsWith(`${platform}/`));

/** Every §4 rule beyond the format. `states` are the feature's live manifest state ids. */
export const checkPlan = (
  plan: Plan,
  feature: string,
  states: string[],
  exists: (ref: string) => boolean,
  file = "plan",
  near: (ref: string, excerpt: string) => boolean = () => true,
): Failure[] => {
  const failures = [...plan.errors];
  const fail = (line: number, message: string, id = "plan-format") => failures.push({ id, message, file, line });
  if (plan.feature !== feature) fail(1, `the first line must be "# ${feature}"`);
  if (!plan.checkpoints.length) fail(1, "no checkpoints");
  else if (plan.checkpoints[0].name !== "skeleton") fail(plan.checkpoints[0].line, "the first checkpoint is `skeleton`");
  const names = new Set<string>();
  for (const cp of plan.checkpoints) {
    if (cp.name !== "skeleton" && !CHECKPOINT.test(cp.name)) fail(cp.line, `"${cp.name}": a checkpoint is 2–6 lowercase words joined by hyphens`);
    if (names.has(cp.name)) fail(cp.line, `checkpoint "${cp.name}" appears twice`);
    names.add(cp.name);
    if (!cp.lines.length) fail(cp.line, `checkpoint "${cp.name}" has no lines`);
    const covered = cp.lines.filter((l) => l.kind === "covered");
    if (covered.length > 1) fail(covered[1].line, `checkpoint "${cp.name}" has more than one covered line`);
    for (const line of covered) {
      // Covered by a checkpoint already in `names`: an earlier one, never itself.
      if (line.kind === "covered" && (line.by === cp.name || !names.has(line.by)))
        fail(line.line, `covered: "${line.by}" isn't a checkpoint before "${cp.name}"`);
    }
    if (covered.length && !cp.lines.some((l) => l.kind === "behavior" || l.kind === "edge"))
      fail(cp.line, `checkpoint "${cp.name}" is covered but has no behavior or edge lines for its tests`);
    for (const line of cp.lines)
      if ((line.kind === "dedupes" || line.kind === "empty-is-absent" || line.kind === "differs") && !plan.checkpoints.some((c) => c.lines.some((l) => l.kind === "decision" && l.id === line.decision && l.disposition === "fix")))
        fail(line.line, `${line.kind}: "${line.decision}" isn't a fix decision in this plan`);
    for (const line of cp.lines) if (line.kind === "writes") for (const path of line.paths) {
      const problem = writesProblem(path, feature);
      if (problem) fail(line.line, `writes: "${path}" ${problem}`);
    }
  }
  const seen = new Map<string, number>();
  const decisions = new Set<string>();
  const feedback = new Set<string>();
  for (const line of plan.checkpoints.flatMap((cp) => cp.lines)) {
    if ((line.kind === "behavior" || line.kind === "edge" || line.kind === "decision") && REF.test(line.ref) && !exists(line.ref))
      fail(line.line, `${line.ref} doesn't exist in the reference`, "plan-ref");
    else if ((line.kind === "behavior" || line.kind === "edge" || line.kind === "decision") && line.excerpt && !near(line.ref, line.excerpt))
      fail(line.line, `\`${line.excerpt}\` isn't within 3 lines of ${line.ref}: cite the line that has it`, "plan-excerpt");
    if (line.kind === "state") {
      if (!states.includes(line.state)) fail(line.line, `${line.state} isn't a live manifest state of ${feature}`, "plan-state");
      if (seen.has(line.state)) fail(line.line, `${line.state} is already under another checkpoint (line ${seen.get(line.state)})`, "plan-state");
      seen.set(line.state, line.line);
    }
    if (line.kind === "feedback") {
      if (feedback.has(line.id)) fail(line.line, `feedback ${line.id} appears twice`);
      feedback.add(line.id);
    }
    if (line.kind === "decision") {
      if (!new RegExp(`^${feature.replace(/\./g, "\\.")}-bug-\\d+$`).test(line.id)) fail(line.line, `decision ids are ${feature}-bug-<n>`);
      if (decisions.has(line.id)) fail(line.line, `${line.id} appears twice`);
      decisions.add(line.id);
    }
  }
  for (const state of states.filter((s) => !seen.has(s))) fail(1, `manifest state ${state} isn't under any checkpoint`, "plan-state");
  return failures;
};

const runId = (feature: string, ...parts: string[]) => [feature, ...parts, stamp()].join("-");

// --- Commands -----------------------------------------------------------------------------

export const plan = (args: string[]): Result => {
  const [sub, ...rest] = args;
  const { positional } = parseArgs(rest, []);
  const [feature] = positional;
  if (!["start", "check", "discard"].includes(sub) || !feature || positional.length !== 1) throw new UsageError("rn2native plan start|check|discard <feature>");
  if (sub === "discard") return planDiscard(feature);
  return sub === "start" ? planStart(feature) : planCheck(feature);
};

export const planStart = (feature: string): Result => {
  const manifest = loadManifest(ROOT);
  const entry = findFeature(manifest, feature);
  const { path, created } = ensureWorktree(feature);
  // The agent writes plan_path next; git keeps no empty plans/ in a fresh worktree.
  mkdirSync(join(path, "plans"), { recursive: true });
  const id = runId(feature, "plan");
  recordRun(path, id, "plan", { feature });
  const lock = readLock(path, feature);
  const existing = existsSync(join(path, planPath(feature))) ? parsePlan(readFileSync(join(path, planPath(feature)), "utf8")) : null;
  const flows = flowsFor(manifest, feature);
  return result(
    "plan start",
    "PASS",
    [],
    {
      worktree: path,
      created,
      branch: branchFor(feature),
      plan_path: planPath(feature),
      read: [...entry.rn_sources, ...flows.map((flow) => flow.source).filter(Boolean), ...states(manifest, feature).flatMap((s) => (s.entry ? [s.entry] : []))].filter(unique),
      states: states(manifest, feature),
      checkpoints: existing?.checkpoints.map((cp) => cp.name) ?? [],
      plan_checked: !!lock.plan && planChecked(path, feature),
      bug_parity: entry.bug_parity,
      // Copied into the plan as they are; only new decisions are proposed (#38).
      approved_decisions: [...readDecisions(path, feature).values()],
      risk: entry.risk,
    },
    { run_id: id },
  );
};

const states = (manifest: Manifest, feature: string) => liveStates(manifest, findFeature(manifest, feature));
const unique = <T>(value: T, index: number, all: T[]) => all.indexOf(value) === index;

export const planCheck = (feature: string): Result => {
  const root = featureRoot(feature);
  const manifest = loadManifest(root);
  const ids = states(manifest, feature).map((s) => s.id);
  const file = planPath(feature);
  if (!existsSync(join(root, file))) return result("plan check", "FAIL", [{ id: "plan-missing", message: `${file} doesn't exist` }]);
  // Citations the pinned RN code has shifted follow their excerpts first; the plan is committed below.
  const { text: anchored, moved } = reanchor(root, readFileSync(join(root, file), "utf8"), file);
  if (moved.length) writeFileSync(join(root, file), anchored);
  const parsed = parsePlan(anchored, file);
  const failures = checkPlan(parsed, feature, ids, refExists(root), file, excerptNear(root));
  const proposed = parsed.checkpoints.flatMap((cp) => cp.lines).flatMap((l) => (l.kind === "decision" ? [{ id: l.id, disposition: l.disposition, text: l.text, ref: l.ref }] : []));
  if (decisionsTampered(root, feature, branchBase(root)))
    failures.push({ id: "decisions-edited", message: `${decisionsPath(feature)} is the owner's: it changes only through rn2native decision approve`, file: decisionsPath(feature) });
  const { mismatched, pending } = checkDecisions(feature, proposed, readDecisions(root, feature));
  failures.push(...mismatched);
  const noProgress = recordProgress(`plan-check-${feature}`, failures.length, !failures.length, failures.map((f) => f.id));
  if (failures.length) return result("plan check", "FAIL", failures, { no_progress: noProgress });
  // Each line read against the code it cites (#37).
  const reviewed = reviewPlan(root, feature, parsed, file);
  if (reviewed.status !== "PASS") return result("plan check", reviewed.status, reviewed.failures, { no_progress: false });
  // Unapproved bug decisions don't stop the work (#38, owner 2026-11-20): the plan's proposal is
  // built, and the decisions are collected for the owner (rn2native status, rn2native run, the PR body). An
  // approval that differs later fails the next plan check (decision-mismatch) for port-plan to repair.

  // Record the hash and commit the plan with it, so later gates can tell when it changed.
  // Under the repo lock, so the other lane's integrity gate never sees the lock written but not
  // committed.
  const sha = fileHash(join(root, file));
  const commit = withRepoLock(root, () => {
    const lock = readLock(root, feature);
    if (lock.plan?.sha256 !== sha) {
      lock.plan = { sha256: sha, checked_at: new Date().toISOString() };
      writeLock(root, lock);
    }
    return commitPaths(root, [file, `plans/${feature}.lock`], `plan: ${feature}`, `Port-Plan: ${feature}`);
  });
  const decisions = parsed.checkpoints.flatMap((cp) => cp.lines).filter((l) => l.kind === "decision");
  return result("plan check", "PASS", [], {
    plan_sha256: sha,
    commit,
    ...(moved.length ? { reanchored: moved } : {}),
    checkpoints: parsed.checkpoints.map((cp) => ({
      name: cp.name,
      behaviors: cp.lines.filter((l) => l.kind === "behavior").length,
      edges: cp.lines.filter((l) => l.kind === "edge").length,
      states: cp.lines.flatMap((l) => (l.kind === "state" ? [l.state] : [])),
    })),
    // `fix` decisions are the only accepted differences from the reference (§4).
    decisions: decisions.map((d) => (d.kind === "decision" ? { id: d.id, disposition: d.disposition, behavior: d.text, ref: d.ref } : d)),
    pending_decisions: pending.map(({ id, disposition, text, ref }) => ({ id, proposed: disposition, behavior: text, ref })),
    approve_all: approveAllCommand(feature, pending),
    no_progress: false,
  });
};

/**
 * Commits `paths` in `root` when they changed; returns the new commit's sha, or null. Holds the
 * repository's index lock and commits only the paths' own staged changes (`git commit -- <paths>`),
 * so a parallel lane's staged files never land in this commit (rn2native run --parallel).
 */
export const commitPaths = (root: string, paths: string[], subject: string, trailer: string): string | null =>
  withRepoLock(root, () => {
    run("git", ["add", "--", ...paths], { cwd: root, timeoutMinutes: 2 });
    const staged = run("git", ["diff", "--cached", "--name-only", "-z", "--", ...paths], { cwd: root, timeoutMinutes: 2 }).stdout.split("\0").filter(Boolean);
    if (!staged.length) return null;
    const commit = run("git", ["commit", "-q", "-m", subject, "-m", trailer, "--", ...staged], { cwd: root, timeoutMinutes: 2 });
    if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr.trim()}`);
    return run("git", ["rev-parse", "HEAD"], { cwd: root, timeoutMinutes: 1 }).stdout.trim();
  });

/** Source references of a checkpoint's behavior, edge and decision lines (repo paths without the line). */
export const refsOf = (cp: Checkpoint): string[] => cp.lines.flatMap((l) => ("ref" in l ? [l.ref.slice(0, l.ref.lastIndexOf(":"))] : []));

/** A repair checkpoint from `rn2native pr feedback`: only feedback lines, and no tests to lock. */
/** The checkpoint's `covered` line: its behavior was built earlier, so its tests may pass on the stub. */
export const coveredBy = (cp: Checkpoint): string | null => cp.lines.flatMap((l) => (l.kind === "covered" ? [l.by] : []))[0] ?? null;

export const isRepair = (cp: Checkpoint) => cp.lines.length > 0 && cp.lines.every((l) => l.kind === "feedback");

/** Whether a checkpoint has work on `platform` (repair checkpoints may be for one platform). */
export const appliesTo = (cp: Checkpoint, platform: string) => cp.lines.some((l) => l.kind !== "feedback" || l.platforms === "both" || l.platforms === platform);

/** The plan's checkpoints in order (the plan must have passed `plan check`). */
export const checkpointsOf = (root: string, feature: string): Checkpoint[] =>
  parsePlan(readFileSync(join(root, planPath(feature)), "utf8")).checkpoints;
