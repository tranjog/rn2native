// rn2native evidence summarize <run-id> and rn2native checkpoint commit <run-id> (tooling-contract.md §2).
//
// The summary is the one committed piece of a checkpoint's evidence (.gitignore keeps
// evidence/**/summary.md): the scope, the gate runs and the final gate's result. Everything it
// links to stays local. `checkpoint commit` needs a full gate (through review) that passed on the
// platform's current tree, and commits only that platform's paths plus the summary: both
// platforms share the worktree, and the other one may be mid-checkpoint. On a checkpoint that is
// already committed, the same gate rules give a repair commit (`Port-Checkpoint-Repair:`), which
// replaces the summary with the repair run's and never counts as the checkpoint's commit.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, redact } from "./account.ts";
import { checkpointTrailer, isCommitted, repairTrailer } from "./checkpoint.ts";
import { type RunRecord, findRun, gateHistory, scopePaths, treeState } from "./gate.ts";
import { planPath, readLock } from "./lock.ts";
import { prune } from "./prune.ts";
import { appliesTo, checkpointsOf, commitPaths } from "./plan.ts";
import { type Answer, type Noted, type Rejection, readAnswers, readRejections } from "./review.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { run as exec, writeArtifact } from "./util.ts";

export const summaryPath = (feature: string, checkpoint: string, platform: string) => `evidence/${feature}/${checkpoint}/${platform}/summary.md`;

type GateResult = { status: string; gate?: string; failures: Array<{ id: string; message: string; answer?: string }>; failures_total: number; data: Record<string, any> };

/** The result.json of a run's last full gate (through review), else its last gate cycle, or null. */
export const lastGateResult = (root: string, runId: string): GateResult | null => {
  const history = gateHistory(root, runId);
  const last = history.filter((r) => r.through === "review").at(-1) ?? history.at(-1);
  const path = last && join(root, "evidence/runs", runId, `gate-${last.cycle}`, "result.json");
  return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};

/** The summary's Markdown (pure, for tests). */
export const renderSummary = (input: {
  run: RunRecord;
  head: string;
  planSha: string | null;
  history: ReturnType<typeof gateHistory>;
  last: GateResult | null;
  decisions: string[];
  escalation: { reason: string; note: string } | null;
  answers?: Answer[];
  rejections?: Rejection[];
  /** A repair of an already committed checkpoint. */
  repair?: boolean;
}): string => {
  const { run, last } = input;
  const lines = [
    `# ${run.feature} · ${run.checkpoint} · ${run.platform}`,
    "",
    `- Run: \`${run.run_id}\`, started ${run.started_at}`,
    `- Parent commit: \`${input.head.slice(0, 12)}\``,
    `- Plan sha256: \`${input.planSha ?? "unchecked"}\``,
    `- Tooling tree: \`${last?.data?.tooling_sha ?? "unknown"}\``,
    `- Device: \`${run.device}\``,
  ];
  if (input.repair) lines.push("- **Repair** of the committed checkpoint: this run's gates cover the fix; the first commit's summary is in its history.");
  if (input.escalation) lines.push(`- **Escalated:** \`${input.escalation.reason}\`: ${input.escalation.note}`);
  lines.push("", "## Gates", "");
  if (last) {
    lines.push("| Gate | Status | Seconds |", "|---|---|---:|");
    for (const [gate, status] of Object.entries(last.data.gates ?? {})) lines.push(`| ${gate} | ${status} | ${last.data.durations?.[gate] ?? ""} |`);
    lines.push("", `Final result: **${last.status}**${last.gate ? ` at \`${last.gate}\`` : ""}, cycle ${last.data.repair_cycle ?? "?"}.`);
    if (last.data.journey?.flows?.length) lines.push("", `Journey flows compared with their RN captures: ${last.data.journey.flows.map((f: string) => `\`${f}\``).join(", ")}.`);
    if (last.failures.length) lines.push("", "Failures:", "", ...last.failures.map((f) => `- \`${f.id}\`: ${f.message}`));
  } else lines.push("No gate has run.");
  lines.push("", "## Gate runs", "", "| Cycle | Through | Stopped at | Status | Failures |", "|---:|---|---|---|---:|");
  for (const r of input.history) lines.push(`| ${r.cycle} | ${r.through} | ${r.gate} | ${r.status} | ${r.failures_total} |`);
  if (input.decisions.length) lines.push("", "## Decisions in this checkpoint", "", ...input.decisions.map((d) => `- ${d}`));
  // Findings that didn't fail the gate (minor, or outside the changes a later review read).
  const noted = [...((last?.data?.review?.noted ?? []) as Noted[]), ...((last?.data?.visual?.noted ?? []) as Noted[])];
  if (noted.length) {
    lines.push("", "## Noted review findings", "");
    for (const n of noted) lines.push(`- ${n.kind} ${n.severity}${n.reason === "outside-changes" ? ", outside the reviewed changes" : ""}: ${n.problem} (\`${n.locations[0] ?? ""}\`)`);
  }
  // Findings the porter answered instead of changing code; the owner checks each one.
  const answers = input.answers ?? [];
  if (answers.length) {
    const restated = new Set((last?.failures ?? []).flatMap((f) => (f.answer ? [f.answer] : [])));
    lines.push("", "## Answered review findings", "");
    for (const a of answers)
      lines.push(`- \`${a.id}\` (${a.kind} review, gate ${a.cycle}, ${a.finding_id}): ${a.finding.problem}`, `  - Answer: ${a.note} (\`${a.ref}\`)${restated.has(a.id) ? " **Restated by the reviewer.**" : ""}`);
  }
  // Findings the owner rejected; later reviews were told not to raise them.
  const rejections = input.rejections ?? [];
  if (rejections.length) {
    lines.push("", "## Rejected review findings", "");
    for (const r of rejections) lines.push(`- \`${r.id}\` (${r.kind} review, gate ${r.cycle}, ${r.finding_id}): ${r.finding.problem}`, `  - Rejected: ${r.reason}`);
  }
  return `${lines.join("\n")}\n`;
};

export const escalationOf = (root: string, runId: string): { reason: string; note: string } | null => {
  const path = join(root, "evidence/runs", runId, "escalation.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};

/** Writes the run's summary; returns its repo-relative path. */
export const writeSummary = (root: string, run: RunRecord, repair = false): string => {
  const cp = checkpointsOf(root, run.feature).find((c) => c.name === run.checkpoint);
  const decisions = (cp?.lines ?? []).flatMap((l) => (l.kind === "decision" ? [`\`${l.id}\` (${l.disposition}): ${l.text}`] : []));
  const markdown = renderSummary({
    run,
    head: exec("git", ["rev-parse", "HEAD"], { cwd: root, timeoutMinutes: 1 }).stdout.trim(),
    planSha: readLock(root, run.feature).plan?.sha256 ?? null,
    history: gateHistory(root, run.run_id),
    last: lastGateResult(root, run.run_id),
    decisions,
    escalation: escalationOf(root, run.run_id),
    answers: readAnswers(root, run.run_id),
    rejections: readRejections(root, run.run_id),
    repair,
  });
  const path = summaryPath(run.feature, run.checkpoint, run.platform);
  writeArtifact(join(root, path), redact(markdown, accountSecrets()));
  return path;
};

export const evidence = (args: string[]): Result => {
  const [sub, runId, ...rest] = args;
  if (sub === "prune") return prune(args.slice(1));
  if (sub !== "summarize" || !runId || rest.length) throw new UsageError("rn2native evidence summarize <run-id> | rn2native evidence prune [--older-than <days>] [--apply]");
  const { root, run } = findRun(runId);
  const path = writeSummary(root, run);
  return result("evidence summarize", "PASS", [], { summary_path: path, worktree: root }, { run_id: runId });
};

/** The commit message and trailer for a checkpoint commit, or a repair of a committed one (pure, for tests). */
export const commitMessage = (feature: string, checkpoint: string, platform: string, repair: boolean): { subject: string; trailer: string } =>
  repair
    ? { subject: `checkpoint repair: ${feature} ${checkpoint} ${platform}`, trailer: repairTrailer(feature, checkpoint, platform) }
    : { subject: `checkpoint: ${feature} ${checkpoint} ${platform}`, trailer: checkpointTrailer(feature, checkpoint, platform) };

/** The plan's first checkpoint not yet committed on the platform, or null when they all are. */
export const nextCheckpoint = (order: string[], committed: (checkpoint: string) => boolean): string | null => order.find((cp) => !committed(cp)) ?? null;

/** Whether `path` has uncommitted changes, tracked or new. */
const treeChanged = (root: string, path: string): boolean =>
  exec("git", ["status", "--porcelain", "--", path], { cwd: root, timeoutMinutes: 1 }).stdout.trim() !== "";

export const checkpointCommit = (args: string[]): Result => {
  const [runId, ...rest] = args;
  if (!runId || rest.length) throw new UsageError("rn2native checkpoint commit <run-id>");
  const { root, run } = findRun(runId);
  const { feature, checkpoint, platform } = run;
  const repair = isCommitted(root, feature, checkpoint, platform);
  const passes = gateHistory(root, runId).filter((r) => r.through === "review" && r.status === "PASS");
  if (!passes.length) throw new Stop("BLOCKED", { id: "gate-unpassed", message: `no full gate has passed for ${runId}: rn2native gate ${feature} ${checkpoint} ${platform}` });
  const tree = treeState(root, scopePaths(platform));
  if (!passes.some((r) => r.tree === tree))
    throw new Stop("BLOCKED", { id: "gate-stale", message: `${platform}/, shared/ or plans/ changed after the last passing gate: run rn2native gate ${feature} ${checkpoint} ${platform} again` });
  if (repair && !treeChanged(root, `${platform}/`))
    throw new Stop("BLOCKED", { id: "nothing-to-repair", message: `${checkpoint} is already committed on ${platform} and ${platform}/ has no changes to commit` });
  const summary = writeSummary(root, run, repair);
  const message = commitMessage(feature, checkpoint, platform, repair);
  const commit = commitPaths(root, [`${platform}/`, summary], message.subject, message.trailer);
  if (!commit) throw new Error("nothing was committed");
  const order = checkpointsOf(root, feature)
    .filter((cp) => appliesTo(cp, platform))
    .map((cp) => cp.name);
  const next = nextCheckpoint(order, (cp) => isCommitted(root, feature, cp, platform));
  return result("checkpoint commit", "PASS", [], { commit, repair, summary_path: summary, branch: `feature/${feature}`, next_checkpoint: next, plan: planPath(feature) }, { run_id: runId });
};
