// The review gate (tooling-contract.md §6): writes an arch and a parity packet for the checkpoint's
// diff, runs each through `rn2native agent run --skill port-review --role reviewer` in a fresh process, and
// validates the reviewer's rn2native-review/1 JSON. The reviewer gives findings, never a verdict: any valid
// finding fails the gate. Output that isn't valid gets one retry, then INVALID reviewer-invalid.
// The porter's answers to earlier findings (`rn2native finding answer`) go into the next packet: the
// reviewer drops an answered finding or restates it, and a restated one is a `disputed-finding`.
// A finding the owner rejects (`rn2native finding reject`) goes into later packets as `rejected`: the
// reviewer doesn't raise it again, and it is no longer among the findings the next review checks.
//
// Reviews converge: the first review of a run reads the whole checkpoint diff; each later one reads
// only what changed since the review before (`mode: "changes"`), checks that review's findings, and
// may raise new ones only on changed lines. Minor findings, and new ones outside the changes, are
// noted for the owner (summary and PR body) and don't fail the gate.
// A reviewer cut off at its output limit (a model stuck repeating itself) also gets one retry, then
// INFRA. Features the manifest marks `risk: high` are reviewed by the reviewer-high-risk role.
// Audits and drift sweeps are after the pilot.

import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { accountSecrets, findSecrets } from "./account.ts";
import { agentRun } from "./agent.ts";
import type { GateOutcome, GateScope } from "./gate.ts";
import { findFeature, loadManifest } from "./manifest.ts";
import { planPath, readLock } from "./lock.ts";
import { checkpointsOf, refExists } from "./plan.ts";
import type { Failure } from "./result.ts";
import { branchBase, run, writeArtifact } from "./util.ts";

const git = (root: string, ...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 2 });

/**
 * The diff starts after the platform's last committed checkpoint or checkpoint repair, or where the
 * branch left main. When `rn2native feature sync` merged main since that checkpoint, the base is the
 * checkpoint with that main merged in (a tree, `git merge-tree`), so what main brought isn't the
 * checkpoint's to review (auth.login biometrics-arrival, 2026-11-23: #155's foundation in the
 * diff). Where that merge conflicts, the checkpoint itself.
 */
export const reviewBase = (root: string, feature: string, platform: string): string => {
  const base = branchBase(root);
  const last = git(
    root,
    "log",
    "-1",
    "--format=%H",
    `--grep=^Port-Checkpoint: ${feature}/[^/]*/${platform}$`,
    `--grep=^Port-Checkpoint-Repair: ${feature}/[^/]*/${platform}$`,
    `${base}..HEAD`,
  ).stdout.trim();
  if (!last) return base;
  // The newest sync since the checkpoint: its second parent is main as it was merged.
  const merged = git(root, "log", "-1", "--merges", "--first-parent", "--format=%P", `${last}..HEAD`).stdout.trim().split(" ")[1];
  if (!merged) return last;
  const tree = git(root, "merge-tree", "--write-tree", last, merged);
  return tree.status === 0 ? tree.stdout.split("\n")[0].trim() : last;
};

/** The platform's changes since `base`, untracked files included, without the locked tests (the spec). */
export const checkpointDiff = (root: string, base: string, platform: string, excluded: string[]): string => {
  const pathspec = [`${platform}/`, ...excluded.map((path) => `:(exclude)${path}`)];
  const tracked = git(root, "diff", base, "--", ...pathspec).stdout;
  const untracked = git(root, "ls-files", "--others", "--exclude-standard", "--", ...pathspec)
    .stdout.split("\n")
    .filter(Boolean)
    .map((path) => run("git", ["diff", "--no-index", "--", "/dev/null", path], { cwd: root, timeoutMinutes: 1 }).stdout)
    .join("");
  return tracked + untracked;
};

export type Finding = {
  severity: "blocker" | "major" | "minor";
  rule: string | null;
  rn_ref: string | null;
  locations: string[];
  problem: string;
  fix: string;
  /** The id of the porter's answer this finding restates. */
  answer?: string | null;
  /** The `finding_id` of the previous review's finding this one restates (it isn't resolved). */
  previous?: string | null;
  /** The finding can only be fixed outside the native code. */
  needs?: "plan" | "tests" | "manifest" | null;
};

export const NEEDS = ["plan", "tests", "manifest"];

/** The porter's reply to a review finding (`rn2native finding answer`), kept in the run's answers.json. */
export type Answer = { id: string; cycle: number; finding_id: string; kind: string; finding: Finding; note: string; ref: string; at: string };

export const answersPath = (runId: string) => join("evidence/runs", runId, "answers.json");

export const readAnswers = (root: string, runId: string): Answer[] => {
  const path = join(root, answersPath(runId));
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
};

/** The owner's rejection of a review finding (`rn2native finding reject`), kept in the run's rejections.json. */
export type Rejection = { id: string; cycle: number; finding_id: string; kind: string; finding: Finding; answer: string | null; reason: string; at: string };

export const rejectionsPath = (runId: string) => join("evidence/runs", runId, "rejections.json");

export const readRejections = (root: string, runId: string): Rejection[] => {
  const path = join(root, rejectionsPath(runId));
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
};

/** Rule ids the platform's architecture doc defines (IOS-ARCH-001, AND-ARCH-003, …). */
export const ruleIds = (root: string, platform: string): Set<string> => {
  const doc = join(root, `docs/architecture-${platform}.md`);
  return new Set(existsSync(doc) ? (readFileSync(doc, "utf8").match(/\b(?:IOS|AND)-[A-Z]+-\d+\b/g) ?? []) : []);
};

/** The last JSON object in the output with schema rn2native-review/1, or null. */
export const extractReview = (output: string): unknown => {
  const end = output.lastIndexOf("}");
  for (let start = output.lastIndexOf("{", end); start >= 0; start = output.lastIndexOf("{", start - 1)) {
    try {
      const parsed = JSON.parse(output.slice(start, end + 1));
      if (parsed?.schema === "rn2native-review/1") return parsed;
    } catch {
      // keep looking further back
    }
  }
  return null;
};

/**
 * Validates rn2native-review/1: every finding needs a known rule, an existing rn_ref, or two locations.
 * `answer` must name one of the packet's answers; `needs` is plan, tests or manifest.
 */
export const validateReview = (
  parsed: unknown,
  rules: Set<string>,
  refOk: (ref: string) => boolean,
  answerIds: Set<string> = new Set(),
  previousIds: Set<string> = new Set(),
): { findings: Finding[]; errors: string[] } => {
  const errors: string[] = [];
  if (!parsed || typeof parsed !== "object") return { findings: [], errors: ["no JSON object with \"schema\": \"rn2native-review/1\" in the final message"] };
  const findings = (parsed as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return { findings: [], errors: ["\"findings\" must be an array"] };
  findings.forEach((f, i) => {
    const at = `findings[${i}]`;
    if (!f || typeof f !== "object") return errors.push(`${at} isn't an object`);
    const { severity, rule, rn_ref: rnRef, locations, problem, fix, answer, needs, previous } = f as Record<string, unknown>;
    if (previous != null && !previousIds.has(previous as string)) errors.push(`${at}.previous must be the finding_id of one of the packet's previous findings`);
    if (answer != null && !answerIds.has(answer as string)) errors.push(`${at}.answer must be the id of one of the packet's answers`);
    if (needs != null && !NEEDS.includes(needs as string)) errors.push(`${at}.needs must be ${NEEDS.join(", ")} or null`);
    if (!["blocker", "major", "minor"].includes(severity as string)) errors.push(`${at}.severity must be blocker, major or minor`);
    if (typeof problem !== "string" || !problem.trim()) errors.push(`${at}.problem is empty`);
    if (typeof fix !== "string" || !fix.trim()) errors.push(`${at}.fix is empty`);
    if (!Array.isArray(locations) || !locations.length || !locations.every((l) => typeof l === "string")) errors.push(`${at}.locations must list path:line strings`);
    const cited =
      (typeof rule === "string" && rules.has(rule)) ||
      (typeof rnRef === "string" && /^reference\/rn\/\S+:\d+$/.test(rnRef) && refOk(rnRef)) ||
      (Array.isArray(locations) && locations.length >= 2);
    if (!cited) errors.push(`${at} cites no known rule, existing rn_ref or two locations`);
  });
  return { findings: errors.length ? [] : (findings as Finding[]), errors };
};

/** A finding as a gate failure. `findingId` (`parity-1`) is what `rn2native finding answer` takes. */
export const toFailure = (kind: string, finding: Finding, artifact: string, findingId?: string): Failure => {
  const [file, line] = (finding.locations[0] ?? "").split(":");
  return {
    id: finding.answer ? "disputed-finding" : "finding",
    ...(findingId ? { finding_id: findingId } : {}),
    message: finding.problem,
    review: kind,
    severity: finding.severity,
    rule: finding.rule,
    rn_ref: finding.rn_ref,
    fix: finding.fix,
    locations: finding.locations,
    ...(finding.answer ? { answer: finding.answer } : {}),
    ...(finding.previous ? { previous: finding.previous } : {}),
    ...(finding.needs ? { needs: finding.needs } : {}),
    ...(file ? { file } : {}),
    ...(line && /^\d+$/.test(line) ? { line: Number(line) } : {}),
    artifact,
  };
};

type PacketAnswer = { id: string; finding: Pick<Finding, "problem" | "fix" | "locations" | "rule" | "rn_ref">; note: string; ref: string };
type PacketRejection = { id: string; finding: Pick<Finding, "problem" | "fix" | "locations" | "rule" | "rn_ref">; reason: string };
type PreviousFinding = Pick<Finding, "severity" | "problem" | "fix" | "locations" | "rule" | "rn_ref"> & { finding_id: string };
type Packet = {
  kind: "arch" | "parity";
  scope: string;
  checkpoint: string;
  /** `full`: the whole checkpoint; `changes`: what changed since the previous review. */
  mode: "full" | "changes";
  diff: string;
  /** The whole checkpoint diff, for context in `changes` mode. */
  full_diff: string;
  tree: null;
  plan: string;
  feedback: string[];
  /** The previous review's failing findings, to check in `changes` mode. */
  previous: PreviousFinding[];
  answers: PacketAnswer[];
  /** Findings the owner rejected: never reported again. */
  rejected: PacketRejection[];
  docs: string[];
  reference: string[];
};

/** The run's answers to this kind of review, as the packet gives them to the reviewer. */
export const packetAnswers = (answers: Answer[], kind: string, rejections: Rejection[] = []): PacketAnswer[] =>
  answers
    // A rejection settles the finding the answer replied to.
    .filter((a) => a.kind === kind && !rejections.some((r) => r.answer === a.id || (r.kind === a.kind && r.cycle === a.cycle && r.finding_id === a.finding_id)))
    .map((a) => ({
      id: a.id,
      finding: { problem: a.finding.problem, fix: a.finding.fix, locations: a.finding.locations, rule: a.finding.rule, rn_ref: a.finding.rn_ref },
      note: a.note,
      ref: a.ref,
    }));

/** The owner's rejections of this kind of review's findings, as the packet gives them. */
export const packetRejections = (rejections: Rejection[], kind: string): PacketRejection[] =>
  rejections
    .filter((r) => r.kind === kind)
    .map((r) => ({
      id: r.id,
      finding: { problem: r.finding.problem, fix: r.finding.fix, locations: r.finding.locations, rule: r.finding.rule, rn_ref: r.finding.rn_ref },
      reason: r.reason,
    }));

/** The previous review's failing findings the next one checks: those the owner didn't reject. */
export const previousFindings = (before: ReviewRecord & { cycle: number }, kind: string, rejections: Rejection[]): PreviousFinding[] =>
  before.findings
    .filter((f) => !rejections.some((r) => r.kind === kind && r.cycle === before.cycle && r.finding_id === f.finding_id))
    .map(({ finding_id, severity, problem, fix, locations, rule, rn_ref }) => ({ finding_id, severity, problem, fix, locations, rule, rn_ref }));

/** The reviewer's role: reviewer-high-risk for features the manifest marks `risk: high`. */
export const reviewerRole = (risk: string | undefined) => (risk === "high" ? "reviewer-high-risk" : "reviewer");

/** An agent run that stopped at the model's output limit: a degenerate loop worth one retry. */
export const truncated = (failures: Failure[]) => failures.some((f) => /output token limit|response was truncated/i.test(f.message));

// --- convergence ---------------------------------------------------------------------------

/** What one review saw and found, kept as `<gate>/review/<kind>/review.json` for the next one. */
export type ReviewRecord = { base: string; tree: string; findings: Array<Finding & { finding_id: string }> };

/** A git tree of the platform's files as they are now, untracked included (a scratch index). */
export const snapshotTree = (root: string, platform: string): string | null => {
  const index = join(tmpdir(), `port-review-index-${process.pid}-${Date.now()}`);
  const opts = { cwd: root, timeoutMinutes: 2, gitIndex: index };
  try {
    if (run("git", ["read-tree", "HEAD"], opts).status !== 0) return null;
    if (run("git", ["add", "-A", "--", `${platform}/`], opts).status !== 0) return null;
    const tree = run("git", ["write-tree"], opts);
    return tree.status === 0 ? tree.stdout.trim() : null;
  } finally {
    rmSync(index, { force: true });
  }
};

/** The latest review record of this kind in the run, before the current gate cycle. */
export const previousReview = (root: string, runDir: string, kind: string): (ReviewRecord & { cycle: number }) | null => {
  const dir = join(root, runDir);
  if (!existsSync(dir)) return null;
  const cycles = readdirSync(dir)
    .flatMap((name) => (/^gate-\d+$/.test(name) ? [Number(name.slice(5))] : []))
    .sort((a, b) => b - a);
  for (const cycle of cycles) {
    const path = join(dir, `gate-${cycle}`, "review", kind, "review.json");
    if (existsSync(path)) return { ...JSON.parse(readFileSync(path, "utf8")), cycle };
  }
  return null;
};

/** The new-side line ranges of each file's hunks in a unified diff. */
export const changedLines = (patch: string): Map<string, Array<[number, number]>> => {
  const ranges = new Map<string, Array<[number, number]>>();
  let file: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) file = line === "+++ /dev/null" ? null : line.replace(/^\+\+\+ (b\/)?/, "");
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      ranges.set(file, [...(ranges.get(file) ?? []), [start, start + Math.max(count, 1) - 1]]);
    }
  }
  return ranges;
};

/** Whether any of the locations falls in a changed hunk. */
export const inChanges = (locations: string[], ranges: Map<string, Array<[number, number]>>): boolean =>
  locations.some((location) => {
    const at = location.lastIndexOf(":");
    const [path, line] = at > 0 ? [location.slice(0, at), Number(location.slice(at + 1))] : [location, NaN];
    const hunks = ranges.get(path) ?? [];
    return Number.isNaN(line) ? hunks.length > 0 : hunks.some(([from, to]) => line >= from && line <= to);
  });

/**
 * Which findings fail the gate. Minor findings are noted, unless they cite a bug decision. In `changes` mode a new finding (one that
 * restates neither a previous finding nor an answer) located outside the changed lines is noted too:
 * the review before already read that code.
 */
/** Whether a finding names a bug decision (`<feature>-bug-<n>`): the owner approved what it describes. */
export const citesDecision = (f: Finding) => /\b[\w.-]+-bug-\d+\b/.test(`${f.rule ?? ""} ${f.problem}`);

export const triage = (findings: Finding[], changes: Map<string, Array<[number, number]>> | null): { failing: number[]; noted: Array<{ index: number; reason: string }> } => {
  const failing: number[] = [];
  const noted: Array<{ index: number; reason: string }> = [];
  findings.forEach((f, index) => {
    // An owner-approved decision built only in part is a defect whatever its severity.
    if (f.severity === "minor" && !citesDecision(f)) noted.push({ index, reason: "minor" });
    else if (changes && !f.previous && !f.answer && !inChanges(f.locations, changes)) noted.push({ index, reason: "outside-changes" });
    else failing.push(index);
  });
  return { failing, noted };
};

/** A noted finding, as the gate's data, the summary and the PR body list it. */
export type Noted = { kind: string; finding_id: string; severity: string; reason: string; problem: string; locations: string[] };

type ReviewOutcome = GateOutcome & { noted?: Noted[] };

/** One review: packet, reviewer, validation with one retry, triage, and the record for the next. */
const review = (scope: GateScope, packet: Packet, dir: string, role: string, record: Omit<ReviewRecord, "findings">): ReviewOutcome => {
  const packetPath = join(dir, "packet.json");
  writeArtifact(join(scope.root, packetPath), JSON.stringify(packet, null, 2));
  const base = `Review the packet ${packetPath}. Paths are relative to the repository root (your working directory). The checkpoint is "${packet.checkpoint}".`;
  const rules = ruleIds(scope.root, scope.platform);
  const changes = packet.mode === "changes" ? changedLines(readFileSync(join(scope.root, packet.diff), "utf8")) : null;
  let prompt = base;
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const agent = agentRun(["--skill", "port-review", "--role", role, "--prompt", prompt], scope.root);
    if (agent.status !== "PASS") {
      if (attempt === 1 && truncated(agent.failures)) {
        prompt = `${base}\nYour previous answer ran to the output limit without a result. Use the read tools to open the files, then answer with only the rn2native-review/1 JSON.`;
        continue;
      }
      return { status: agent.status, failures: agent.failures.map((f) => ({ ...f, message: `${packet.kind} review: ${f.message}${attempt === 2 ? " (after one retry)" : ""}` })) };
    }
    const output = String(agent.data.output ?? "");
    const artifact = join(dir, `output-${attempt}.txt`);
    writeArtifact(join(scope.root, artifact), output);
    const checked = validateReview(
      extractReview(output),
      rules,
      refExists(scope.root),
      new Set(packet.answers.map((a) => a.id)),
      new Set(packet.previous.map((p) => p.finding_id)),
    );
    if (!checked.errors.length) {
      const ids = checked.findings.map((_, i) => `${packet.kind}-${i + 1}`);
      const { failing, noted } = triage(checked.findings, changes);
      // The next review checks the findings that failed this one.
      const kept = failing.map((i) => ({ ...checked.findings[i], finding_id: ids[i] }));
      writeArtifact(join(scope.root, dir, "review.json"), JSON.stringify({ ...record, findings: kept }, null, 2));
      return {
        status: failing.length ? "FAIL" : "PASS",
        failures: failing.map((i) => toFailure(packet.kind, checked.findings[i], artifact, ids[i])),
        noted: noted.map(({ index, reason }) => {
          const f = checked.findings[index];
          return { kind: packet.kind, finding_id: ids[index], severity: f.severity, reason, problem: f.problem, locations: f.locations };
        }),
      };
    }
    errors = checked.errors;
    prompt = `${base}\nYour previous answer was rejected: ${errors.join("; ")}. Answer again with only the rn2native-review/1 JSON.`;
  }
  return { status: "INVALID", failures: [{ id: "reviewer-invalid", message: `${packet.kind} review: ${errors.join("; ")}`, artifact: dir }] };
};

export const reviewGate = (scope: GateScope): GateOutcome => {
  const locked = Object.values(readLock(scope.root, scope.feature).tests).flatMap((t) => Object.keys(t.files));
  const base = reviewBase(scope.root, scope.feature, scope.platform);
  const diff = checkpointDiff(scope.root, base, scope.platform, locked);
  if (!diff.trim()) return { status: "PASS", failures: [], data: { review: { base, note: "no changes to review" } } };
  // Nothing secret goes to a model (AGENTS.md).
  const secrets = findSecrets(diff, accountSecrets());
  if (secrets.length) return { status: "BLOCKED", failures: [{ id: "redaction", message: `the diff looks like it holds a secret (${[...new Set(secrets)].join(", ")}); nothing was sent` }] };

  const reviewDir = join(scope.dir, "review");
  const diffPath = join(reviewDir, "diff.patch");
  writeArtifact(join(scope.root, diffPath), diff);
  const tree = snapshotTree(scope.root, scope.platform) ?? "";
  const cp = checkpointsOf(scope.root, scope.feature).find((c) => c.name === scope.checkpoint)!;
  // Parity is checked against the checkpoint's own lines and the RN code they cite.
  const refs = [...new Set(cp.lines.flatMap((l) => ("ref" in l ? [l.ref] : [])))];
  // Repair checkpoints carry the owner's PR comments for the reviewers to check against.
  const feedback = cp.lines.flatMap((l) => (l.kind === "feedback" ? [`${l.id}: ${l.text}`] : []));
  const feature = findFeature(loadManifest(scope.root), scope.feature);
  const answers = readAnswers(scope.root, scope.run.run_id);
  const rejections = readRejections(scope.root, scope.run.run_id);
  const runDir = join("evidence/runs", scope.run.run_id);
  const role = reviewerRole(feature.risk);
  const failures: Failure[] = [];
  const noted: Noted[] = [];
  const modes: Record<string, string> = {};
  for (const kind of ["arch", "parity"] as const) {
    const dir = join(reviewDir, kind);
    const before = previousReview(scope.root, runDir, kind);
    // Later reviews read only what changed since the review before, while its base and tree hold.
    const delta =
      before && tree && before.base === base && before.tree && run("git", ["cat-file", "-e", `${before.tree}^{tree}`], { cwd: scope.root, timeoutMinutes: 1 }).status === 0
        ? run("git", ["diff", before.tree, tree, "--", `${scope.platform}/`, ...locked.map((path) => `:(exclude)${path}`)], { cwd: scope.root, timeoutMinutes: 2 }).stdout
        : null;
    const changesPath = join(dir, "changes.patch");
    if (delta !== null) writeArtifact(join(scope.root, changesPath), delta);
    const packet: Packet = {
      kind,
      scope: `${scope.feature} ${scope.checkpoint} ${scope.platform}`,
      checkpoint: scope.checkpoint,
      mode: delta === null ? "full" : "changes",
      diff: delta === null ? diffPath : changesPath,
      full_diff: diffPath,
      tree: null,
      plan: planPath(scope.feature),
      feedback,
      previous: delta === null ? [] : previousFindings(before!, kind, rejections),
      answers: packetAnswers(answers, kind, rejections),
      rejected: packetRejections(rejections, kind),
      docs: kind === "arch" ? [`docs/architecture-${scope.platform}.md`, `${scope.platform}/AGENTS.md`, "AGENTS.md"] : [],
      reference: kind === "parity" ? refs : [],
    };
    modes[kind] = packet.mode;
    const outcome = review(scope, packet, dir, role, { base, tree });
    if (outcome.status !== "PASS" && outcome.status !== "FAIL") return outcome;
    failures.push(...outcome.failures);
    noted.push(...(outcome.noted ?? []));
  }
  return {
    status: failures.length ? "FAIL" : "PASS",
    failures,
    data: { review: { base, role, modes, noted, packets: ["arch", "parity"].map((k) => join(reviewDir, k, "packet.json")) } },
  };
};
