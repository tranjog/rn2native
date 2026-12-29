// rn2native pr open <run-id> [--draft] [--dry-run] and rn2native escalate <run-id> --reason <code> --note "<line>"
// (tooling-contract.md §2, §8). These are the only commands that write to GitHub. They push the
// feature branch, never main, and never merge.
//
// pr open: every plan checkpoint must be committed on both platforms. It records the feature's
// acceptance in the manifest (feature status and the flows it completes set to `accepted`, in an
// `Port-PR:` commit, so merging the PR is the acceptance), pushes, and opens the PR (or updates the
// feature's open PR, such as an escalation's draft). --dry-run does neither and returns the body.
// escalate: records the reason, releases the run's device lock, commits the stopped checkpoint's
// summary and opens a draft PR with the reason (or comments on the open one).

import { ghRun, hasRemote } from "./gh.ts";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { accountSecrets, redact } from "./account.ts";
import { isCommitted } from "./checkpoint.ts";
import { ciRun, loadChecks, readRecord, renderChecklist } from "./ci.ts";
import { WORKFLOW, ciMode, runsLocally } from "./ci-setup.ts";
import { lastGateResult, summaryPath, writeSummary } from "./commit.ts";
import { releaseLock } from "./device.ts";
import { prFeedback } from "./feedback.ts";
import { prHarvest } from "./harvest.ts";
import { type RunRecord, commitsOutsideMm, findRun, gateHistory, latestRun } from "./gate.ts";
import { readDecisions } from "./decision.ts";
import { completedFlows } from "./journey.ts";
import { type Flow, type Manifest, loadManifest } from "./manifest.ts";
import { type Choice, readChoices } from "./panel.ts";
import { type TestLock, planPath, readLock } from "./lock.ts";
import { appliesTo, checkpointsOf, commitPaths, parsePlan } from "./plan.ts";
import { type Answer, type Noted, type Rejection, readAnswers, readRejections } from "./review.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { branchBase, parseArgs, run, stamp, writeArtifact } from "./util.ts";
import { branchFor } from "./worktree.ts";

const PLATFORMS = ["ios", "android"] as const;
const MANIFEST = "docs/parity-manifest.yaml";
export const ESCALATION_CODES = ["reference-unclear", "bug-parity", "protected-change", "architecture", "high-risk", "no-progress", "review-dispute", "infra"];

const git = (root: string, ...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 5 });
const gh = (root: string, args: string[], input?: string) => {
  const step = ghRun(args, { cwd: root, timeoutMinutes: 5, input });
  if (step.missing || step.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh ${args[0]} ${args[1] ?? ""} failed: ${step.stderr.trim() || "gh not found"}` });
  return step.stdout.trim();
};

// --- Manifest ----------------------------------------------------------------------------

/**
 * Sets `field` (an inline map like `{ ios: pending, android: pending }`) to `accepted` for
 * `platforms` in the manifest entry `  - <key>: <id>`, keeping the file's formatting.
 */
export const acceptInManifest = (text: string, key: "feature" | "id", id: string, field: "status" | "human", platforms: readonly string[]): string => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `  - ${key}: ${id}`);
  if (start < 0) throw new Error(`${MANIFEST} has no entry "${key}: ${id}"`);
  for (let i = start + 1; i < lines.length && !/^ {0,2}\S/.test(lines[i]); i++) {
    // A block map (`status:`, then one `  ios: pending` line per platform), as a hand edit may leave it.
    if (lines[i] === `    ${field}:`) {
      for (let j = i + 1; j < lines.length && /^ {6}\S/.test(lines[j]); j++) {
        const pair = lines[j].match(/^( {6}([\w-]+): )(.*)$/);
        if (pair && platforms.includes(pair[2])) lines[j] = `${pair[1]}accepted`;
      }
      return lines.join("\n");
    }
    const m = lines[i].match(new RegExp(`^(    ${field}: )\\{(.*)\\}\\s*$`));
    if (!m) continue;
    const entries = m[2].split(",").map((pair) => pair.split(":").map((part) => part.trim()));
    const map = Object.fromEntries(entries.filter(([k]) => k));
    for (const platform of platforms) map[platform] = "accepted";
    lines[i] = `${m[1]}{ ${Object.entries(map).map(([k, v]) => `${k}: ${v}`).join(", ")} }`;
    return lines.join("\n");
  }
  throw new Error(`${MANIFEST}: "${key}: ${id}" has no ${field} line`);
};

/** Flows this feature completes on each platform (Maestro and manual), by id. */
const flowsByPlatform = (manifest: Manifest, feature: string) => {
  const byId = new Map<string, { flow: Flow; platforms: string[] }>();
  for (const platform of PLATFORMS)
    for (const flow of completedFlows(manifest, feature, platform, ["maestro", "manual"])) {
      const entry = byId.get(flow.id) ?? { flow, platforms: [] };
      entry.platforms.push(platform);
      byId.set(flow.id, entry);
    }
  return [...byId.values()];
};

// --- Body --------------------------------------------------------------------------------

/** Findings the test review left in locked tests: accepted after the repair round, so the owner sees them. */
export const testReviewLines = (tests: Record<string, TestLock>): string[] => {
  const lines = Object.entries(tests).flatMap(([scope, lock]) =>
    (lock.review?.findings ?? []).map((f) => `- [ ] \`${scope}\` (${f.severity}${f.rule ? `, ${f.rule}` : ""}): ${f.problem} (${f.locations.join(", ")})`),
  );
  const unreviewed = Object.entries(tests).filter(([, lock]) => !lock.review).map(([scope]) => `\`${scope}\``);
  return [
    ...(lines.length ? ["Findings accepted after the repair round; check each:", "", ...lines] : ["No open findings."]),
    ...(unreviewed.length ? ["", `Locked before the test review existed: ${unreviewed.join(", ")}.`] : []),
  ];
};

type ScopeRun = { checkpoint: string; platform: string; run: RunRecord | null; answers?: Answer[]; rejections?: Rejection[]; noted?: Noted[] };

/** One line per answered review finding, by checkpoint and platform. */
const answerLines = (scopes: ScopeRun[]): string[] => {
  const lines = scopes.flatMap((s) =>
    (s.answers ?? []).map((a) => `- [ ] ${s.checkpoint} on ${s.platform}, \`${a.id}\` (${a.kind}): ${a.finding.problem} Answer: ${a.note} (\`${a.ref}\`)`),
  );
  return lines.length ? lines : ["None."];
};

/** One line per review finding the owner rejected, by checkpoint and platform. */
const rejectionLines = (scopes: ScopeRun[]): string[] => {
  const lines = scopes.flatMap((s) => (s.rejections ?? []).map((r) => `- ${s.checkpoint} on ${s.platform}, \`${r.id}\` (${r.kind}): ${r.finding.problem} Rejected: ${r.reason}`));
  return lines.length ? lines : ["None."];
};

/** One line per noted review finding from each scope's last gate. */
const notedLines = (scopes: ScopeRun[]): string[] => {
  const lines = scopes.flatMap((s) =>
    (s.noted ?? []).map((n) => `- [ ] ${s.checkpoint} on ${s.platform}, ${n.kind} ${n.severity}${n.reason === "outside-changes" ? " (outside the reviewed changes)" : ""}: ${n.problem} (\`${n.locations[0] ?? ""}\`)`),
  );
  return lines.length ? lines : ["None."];
};

/** The PR body (§8): plan, decisions, gate results per platform, escalations, one section per flow. */
/**
 * The panel's choices (panel.ts), each to confirm: the escalation, the option taken and how, the
 * options weighed and each panelist's vote. Nothing when the panel settled nothing.
 */
export const choicesSection = (choices: Choice[]): string[] => {
  if (!choices.length) return [];
  return [
    "## Panel choices",
    "",
    "Escalations a panel of agents settled instead of stopping the run (owner 2026-11-28). **Confirm each**, or say which to redo: the change is in the commits named.",
    "",
    ...choices.flatMap((c) => {
      const chosen = c.options.find((o) => o.id === c.chosen)!;
      const votes = c.votes.map((v) => `${v.role}${v.model ? ` (${v.model.split("/").pop()})` : ""}: ${v.vote ?? "abstained"}`).join(", ");
      return [
        `- [ ] \`${c.id}\` ${c.checkpoint} on ${c.platform}, \`${c.escalation.reason}\`: ${c.escalation.note}`,
        `  - **Took ${chosen.id} (${chosen.action}): ${chosen.title}**${chosen.keeps_checks ? "" : " — *changes what the tests check*"}. ${c.rule === "majority" ? "Majority" : "No majority; the proposer's recommendation"} (proposer: ${c.recommended}; ${votes}).${c.commits.length ? ` Commits: ${c.commits.map((s) => `\`${s.slice(0, 7)}\``).join(", ")}.` : ""}`,
        ...c.options.map((o) => `  - ${o.id} (${o.action}): ${o.title} — ${o.why}`),
      ];
    }),
    "",
  ];
};

export const renderBody = (input: {
  feature: string;
  plan: string;
  scopes: Array<ScopeRun & { gate: string; cycles: number; journey: string[] }>;
  escalations: Array<{ checkpoint: string; platform: string; reason: string; note: string; run_id?: string }>;
  /** The escalations the panel settled (plans/<feature>.choices), for the owner to confirm. */
  choices?: Choice[];
  flows: Array<{ flow: Flow; platforms: string[] }>;
  guarded: Flow[];
  /** Locked test scopes (`checkpoint/platform`), for the findings their test review left (#39). */
  tests?: Record<string, TestLock>;
  /** The local checks' checklist (ci.ts renderChecklist), #64. */
  checklist?: string;
  /** Bug decision ids the owner approved (plans/<feature>.decisions); the rest are the plan's proposals, #38. */
  approved?: Set<string>;
  /** Commits on the branch without an `rn2native` trailer (gate.ts commitsOutsideMm), #44. */
  outside?: Array<{ sha: string; subject: string }>;
}): string => {
  const plan = parsePlan(input.plan);
  const decisions = plan.checkpoints.flatMap((cp) => cp.lines.flatMap((l) => (l.kind === "decision" ? [{ ...l, checkpoint: cp.name }] : [])));
  const fixes = decisions.filter((d) => d.disposition === "fix");
  const out = [
    `Native iOS and Android for \`${input.feature}\`, ported checkpoint by checkpoint against the RN reference. Merging accepts the feature and the flows below (the manifest change in this PR).`,
    "",
    "## Plan",
    "",
    `<details><summary>${planPath(input.feature)}: ${plan.checkpoints.map((cp) => cp.name).join(" → ")}</summary>`,
    "",
    "```markdown",
    input.plan.trim(),
    "```",
    "",
    "</details>",
    "",
    "## Bug decisions",
    "",
    ...(decisions.some((d) => !input.approved?.has(d.id))
      ? [
          "Built as the plan proposed; **awaiting your decision** where marked. Approve each with `rn2native decision approve <feature> <id> keep|fix --note \"…\"`; a different call than the proposal sends the plan and its tests back for repair.",
          "",
        ]
      : []),
    ...(decisions.length
      ? decisions.map((d) => `- \`${d.id}\` (${d.disposition}, ${d.checkpoint}): ${d.text} (${d.ref})${input.approved?.has(d.id) ? " (approved)" : " (**awaiting your decision**)"}`)
      : ["None."]),
    "",
    ...choicesSection(input.choices ?? []),
    "## Gates",
    "",
    "| Checkpoint | Platform | Last gate | Gate runs | Summary |",
    "|---|---|---|---:|---|",
    ...input.scopes.map((s) => `| ${s.checkpoint} | ${s.platform} | ${s.gate} | ${s.cycles} | \`${summaryPath(input.feature, s.checkpoint, s.platform)}\` |`),
    "",
    "## Escalations",
    "",
    ...(input.escalations.length
      ? input.escalations.map((e) => {
          const settled = (input.choices ?? []).find((c) => c.escalation.run_id === e.run_id);
          return `- ${e.checkpoint} on ${e.platform}: \`${e.reason}\`: ${e.note}${settled ? ` (settled by panel choice \`${settled.id}\`)` : ""}`;
        })
      : ["None."]),
    "",
    "## Test review",
    "",
    ...testReviewLines(input.tests ?? {}),
    "",
    "## Answered review findings",
    "",
    "Review findings the porter answered with a citation instead of changing code, and the reviewer then dropped. Check each one.",
    "",
    ...answerLines(input.scopes),
    "",
    "## Rejected review findings",
    "",
    "Review findings you rejected with `rn2native finding reject`; later reviews didn't raise them again.",
    "",
    ...rejectionLines(input.scopes),
    "",
    "## Noted review findings",
    "",
    "Minor findings, and findings a later review raised outside the code it was given, don't fail the gate. Fix or dismiss each one.",
    "",
    ...notedLines(input.scopes),
  ];
  for (const { flow, platforms } of input.flows) {
    out.push("", `## Flow: ${flow.id} (${flow.kind})`, "", `Platforms: ${platforms.join(", ")}.${flow.journey ? ` Journey: ${flow.journey}.` : ""}`);
    if (flow.kind === "maestro") {
      const ran = PLATFORMS.filter((p) => input.scopes.some((s) => s.platform === p && s.journey.includes(flow.id)));
      out.push(
        "",
        `- Compared with the RN capture (state, trace, persisted state) by the journey gate on: ${ran.length ? ran.join(", ") : "neither platform (no gate run compared it)"}.`,
        `- RN captures: \`evidence/rn-reference/<platform>/${flow.id}/\`; native runs: \`evidence/runs/<run-id>/gate-<n>/journey/${flow.id}/\` on the machine that ran the gates. Recordings aren't attached.`,
      );
    }
    out.push("", "Known deviations:", "", ...(fixes.length ? fixes.map((d) => `- \`${d.id}\`: ${d.text}`) : ["- None."]));
    out.push("", "Checks:", "", ...((flow.checks ?? []).length ? flow.checks!.map((c) => `- [ ] ${c}`) : ["- [ ] Run the flow on both platforms and compare with RN"]));
  }
  if (input.guarded.length) out.push("", "## Flows whose guarded paths this PR changes", "", ...input.guarded.map((f) => `- [ ] \`${f.id}\`: run it again on both platforms`));
  if (input.outside?.length)
    out.push("", "## Commits outside rn2native", "", "These commits carry no trailer `rn2native` writes. Check each was meant:", "", ...input.outside.map((c) => `- ${c.sha} ${c.subject}`));
  if (input.checklist) out.push("", input.checklist);
  out.push("", "🤖 Opened by `rn2native pr open`; only the owner merges.");
  return `${out.join("\n")}\n`;
};

const escalationsFor = (root: string, feature: string) => {
  const dir = join(root, "evidence/runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => join(dir, name, "escalation.json"))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")))
    .filter((e) => e.feature === feature);
};

/** The open PR for the feature's branch, if any. */
const openPr = (root: string, branch: string): { url: string; isDraft: boolean } | null => {
  if (!hasRemote(root)) return null;
  const list = JSON.parse(gh(root, ["pr", "list", "--state", "open", "--head", branch, "--json", "url,isDraft"])) as Array<{ url: string; isDraft: boolean }>;
  return list[0] ?? null;
};

/**
 * Pushes the feature branch. `verify: false` skips the pre-push checks: an escalation's worktree
 * always holds the stopped port's uncommitted work, which the hook refuses, and its draft PR isn't
 * checked (its comment lists what's uncommitted).
 */
const push = (root: string, branch: string, verify = true) => {
  if (git(root, "branch", "--show-current").stdout.trim() !== branch) throw new Stop("BLOCKED", { id: "wrong-branch", message: `${root} isn't on ${branch}` });
  if (!hasRemote(root))
    throw new Stop("BLOCKED", { id: "no-remote", message: "the project has no git remote to push the feature branch to: add one (git remote add origin <url>), then run rn2native pr open again" });
  const step = git(root, "push", ...(verify ? [] : ["--no-verify"]), "-u", "origin", `${branch}:${branch}`);
  if (step.status !== 0) throw new Stop("INFRA", { id: "push-failed", message: step.stderr.trim().split("\n").pop() ?? "git push failed" });
};

// --- pr open -----------------------------------------------------------------------------

/**
 * `rn2native pr open`'s argument is a checkpoint run id (`<feature>-<checkpoint>-<platform>-<stamp>`), the
 * last run's: its platform decides which checkpoints must be committed. A feature name gets the usage
 * line and what to pass instead.
 */
export const prOpenRunId = (arg: string): string => {
  if (/-(ios|android)-\d{8}T\d{6}Z$/.test(arg)) return arg;
  throw new UsageError(
    `rn2native pr open <run-id> [--draft] [--dry-run]: "${arg}" isn't a checkpoint run id; pass the run_id of the feature's last checkpoint (from checkpoint start, such as ${arg}-<checkpoint>-ios-20261120T101500Z)`,
  );
};

/** Whether main (origin/main, else the local main) accepts `feature` on both platforms: its PR merged. */
export const acceptedOnMain = (root: string, feature: string): boolean => {
  for (const ref of ["origin/main", "main"]) {
    const show = git(root, "show", `${ref}:${MANIFEST}`);
    if (show.status !== 0) continue;
    const entry = (parse(show.stdout) as Manifest).features.find((f) => f.feature === feature);
    return PLATFORMS.every((platform) => entry?.status?.[platform] === "accepted");
  }
  return false;
};

/** The issue a repair checkpoint came from (`issue-<n>-repair-<k>`, rn2native pr feedback --issue), as a list. */
export const issueOf = (checkpoint: string): number[] => {
  const m = /^issue-(\d+)-repair-\d+$/.exec(checkpoint);
  return m ? [Number(m[1])] : [];
};

export type FollowUpCommit = { sha: string; subject: string; trailers: string[] };

/** A merged feature's follow-up PR body: the commits since main, each with its `Port-` trailers, and the checks. */
/** The PR body's checks: the local checklist, or where GitHub runs them when nothing runs locally. */
export const checksSection = (root: string, commit: string): string =>
  runsLocally(ciMode(root))
    ? renderChecklist(loadChecks(root), readRecord(root, commit), commit)
    : `## Checks\n\nGitHub Actions runs \`rn2native ci --tier pr\` on this PR (\`${WORKFLOW}\`).`;

export const renderFollowUpBody = (feature: string, commits: FollowUpCommit[], checklist: string, issues: number[] = []): string =>
  [
    `Follow-up to \`${feature}\`, which main already accepts on iOS and Android: commits made on its branch after its PR merged, such as the owner's bug decisions or a repair checkpoint.`,
    "",
    // A repair from an issue (rn2native pr feedback --issue) closes it when this merges.
    ...(issues.length ? [...issues.map((n) => `Closes #${n}.`), ""] : []),
    "## Commits",
    "",
    ...commits.flatMap((c) => [`- \`${c.sha}\` ${c.subject}`, ...c.trailers.map((t) => `  - \`${t}\``)]),
    "",
    "## Checks",
    "",
    checklist,
    "",
    "🤖 Opened by `rn2native pr open`; only the owner merges.",
    "",
  ].join("\n");

/**
 * Pushes the feature's branch and opens its PR, or updates the open one: an escalation's draft is
 * marked ready unless `--draft` asks to keep it one. Both `pr open` and its follow-up go through here.
 */
const publishPr = (root: string, branch: string, title: string, body: string, flags: Set<string>): { url: string; created: boolean } => {
  push(root, branch);
  const existing = openPr(root, branch);
  if (!existing) return { url: gh(root, ["pr", "create", "--base", "main", "--head", branch, "--title", title, "--body-file", "-", ...(flags.has("draft") ? ["--draft"] : [])], body).split("\n").pop()!, created: true };
  gh(root, ["pr", "edit", existing.url, "--title", title, "--body-file", "-"], body);
  if (existing.isDraft && !flags.has("draft")) gh(root, ["pr", "ready", existing.url]);
  return { url: existing.url, created: false };
};

/**
 * `rn2native pr open` for a feature main already accepts: the checkpoints and the manifest's acceptance are
 * on main, so only the commits since then go up, after the local checks, as their own PR.
 */
const prFollowUp = (root: string, feature: string, runId: string, flags: Set<string>): Result => {
  const log = git(root, "log", "--no-merges", "--format=%h%x1f%s%x1f%(trailers:only,unfold)%x1e", `${branchBase(root)}..HEAD`).stdout;
  const commits: FollowUpCommit[] = log
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, subject, trailers = ""] = entry.split("\x1f");
      return { sha, subject, trailers: trailers.split("\n").filter((line) => line.startsWith("Port-")) };
    });
  if (!commits.length) throw new Stop("BLOCKED", { id: "nothing-to-open", message: `${feature} is accepted on main and its branch has no commits since` });
  const head = () => git(root, "rev-parse", "HEAD").stdout.trim();
  // Issues whose repair checkpoints this follow-up adds (not ones an earlier follow-up landed).
  const onMain = new Set(parsePlan(git(root, "show", `${branchBase(root)}:${planPath(feature)}`).stdout).checkpoints.map((cp) => cp.name));
  const issues = [...new Set(checkpointsOf(root, feature).flatMap((cp) => (onMain.has(cp.name) ? [] : issueOf(cp.name))))];
  const bodyOf = () => redact(renderFollowUpBody(feature, commits, checksSection(root, head()), issues), accountSecrets());
  const title = `${feature}: follow-up`;
  const bodyPath = join("evidence/pr", `${feature}-followup-${stamp()}.md`);
  if (flags.has("dry-run")) {
    writeArtifact(join(root, bodyPath), bodyOf());
    return result("pr open", "PASS", [], { dry_run: true, follow_up: true, title, body_path: bodyPath, url: null }, { run_id: runId, artifacts: bodyPath });
  }
  // With the checks on GitHub only, the workflow runs them on the PR instead.
  const checks = runsLocally(ciMode(root)) ? ciRun(root, { tier: "pr" }) : null;
  if (checks && checks.status !== "PASS") return result("pr open", checks.status, checks.failures, { ci: checks.data, url: null }, { run_id: runId, artifacts: checks.artifacts });
  const body = bodyOf();
  writeArtifact(join(root, bodyPath), body);
  const { url, created } = publishPr(root, branchFor(feature), title, body, flags);
  return result("pr open", "PASS", [], { url, created, follow_up: true, title, body_path: bodyPath }, { run_id: runId, artifacts: bodyPath });
};

const prOpen = (args: string[]): Result => {
  const { flags, positional } = parseArgs(args, [], ["draft", "dry-run"]);
  if (positional.length !== 1) throw new UsageError("rn2native pr open <run-id> [--draft] [--dry-run]");
  const { root, run: started } = findRun(prOpenRunId(positional[0]));
  const { feature } = started;
  if ((started.kind ?? "checkpoint") !== "checkpoint") throw new Stop("BLOCKED", { id: "not-a-checkpoint-run", message: `${started.run_id} is a ${started.kind} run; pass the run id from checkpoint start` });
  // Its PR merged: the checkpoints counted below are main's now, and only later commits go up.
  if (acceptedOnMain(root, feature)) return prFollowUp(root, feature, started.run_id, flags);
  const plan = checkpointsOf(root, feature);
  const order = plan.map((cp) => cp.name);
  const pending = PLATFORMS.flatMap((p) => plan.filter((cp) => appliesTo(cp, p) && !isCommitted(root, feature, cp.name, p)).map((cp) => ({ platform: p, checkpoint: cp.name })));
  const own = pending.filter((p) => p.platform === started.platform);
  if (own.length) throw new Stop("BLOCKED", { id: "checkpoints-pending", message: `not committed on ${started.platform}: ${own.map((p) => p.checkpoint).join(", ")}` });
  if (pending.length)
    throw new Stop("BLOCKED", { id: "other-platform-pending", message: `not committed yet: ${pending.map((p) => `${p.checkpoint} on ${p.platform}`).join(", ")}; the PR opens when both platforms are done` });

  const manifest = loadManifest(root);
  const flows = flowsByPlatform(manifest, feature);
  const changed = git(root, "diff", "--name-only", `${branchBase(root)}..HEAD`).stdout.split("\n").filter(Boolean);
  const guarded = manifest.flows.filter((f) => !flows.some((c) => c.flow.id === f.id) && (f.guards ?? []).some((g) => changed.some((path) => path.startsWith(g))));
  const scopes = order.flatMap((checkpoint) =>
    PLATFORMS.filter((platform) => appliesTo(plan.find((cp) => cp.name === checkpoint)!, platform)).map((platform) => {
      const r = latestRun(root, feature, checkpoint, platform);
      const last = r ? lastGateResult(root, r.run_id) : null;
      return {
        checkpoint,
        platform,
        run: r,
        answers: r ? readAnswers(root, r.run_id) : [],
        rejections: r ? readRejections(root, r.run_id) : [],
        noted: [...((last?.data?.review?.noted as Noted[] | undefined) ?? []), ...((last?.data?.visual?.noted as Noted[] | undefined) ?? [])],
        gate: last ? `${last.status}${last.gate ? ` (${last.gate})` : ""}` : "none",
        cycles: r ? gateHistory(root, r.run_id).length : 0,
        journey: (last?.data?.journey?.flows as string[] | undefined) ?? [],
      };
    }),
  );
  const plannedText = readFileSync(join(root, planPath(feature)), "utf8");
  const tests = readLock(root, feature).tests;
  const bodyWith = (checklist: string) =>
    redact(renderBody({ feature, plan: plannedText, scopes, escalations: escalationsFor(root, feature), choices: readChoices(root, feature), flows, guarded, tests, checklist, outside: commitsOutsideMm(root), approved: new Set(readDecisions(root, feature).keys()) }), accountSecrets());
  const head = () => git(root, "rev-parse", "HEAD").stdout.trim();
  const checklist = () => checksSection(root, head());
  const title = `${feature}: native iOS and Android`;
  const bodyPath = join("evidence/pr", `${feature}-${stamp()}.md`);
  const accepted = { feature, flows: flows.map((f) => ({ id: f.flow.id, platforms: f.platforms })) };
  if (flags.has("dry-run")) {
    writeArtifact(join(root, bodyPath), bodyWith(checklist()));
    return result("pr open", "PASS", [], { dry_run: true, title, body_path: bodyPath, accepted, url: null }, { run_id: started.run_id, artifacts: bodyPath });
  }

  // Merging the PR accepts the feature and its flows (§8).
  let text = readFileSync(join(root, MANIFEST), "utf8");
  text = acceptInManifest(text, "feature", feature, "status", PLATFORMS);
  for (const { flow, platforms } of flows) text = acceptInManifest(text, "id", flow.id, "human", platforms);
  writeFileSync(join(root, MANIFEST), text);
  commitPaths(root, [MANIFEST], `manifest: accept ${feature}`, `Port-PR: ${feature}`);

  // The local checks replace CI (#64): opening, updating or readying the PR needs them to pass on
  // the commit it pushes. Checks that passed on an earlier commit, with no relevant changes since, aren't rerun.
  const checks = runsLocally(ciMode(root)) ? ciRun(root, { tier: "pr" }) : null;
  if (checks && checks.status !== "PASS") return result("pr open", checks.status, checks.failures, { ci: checks.data, url: null }, { run_id: started.run_id, artifacts: checks.artifacts });
  const body = bodyWith(checklist());
  writeArtifact(join(root, bodyPath), body);

  const { url, created } = publishPr(root, branchFor(feature), title, body, flags);
  return result("pr open", "PASS", [], { url, created, title, body_path: bodyPath, accepted }, { run_id: started.run_id, artifacts: bodyPath });
};

export const pr = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "open") return prOpen(rest);
  if (sub === "feedback") return prFeedback(rest);
  if (sub === "harvest") return prHarvest(rest);
  throw new UsageError("rn2native pr open <run-id> [--draft] [--dry-run] | rn2native pr feedback <pr> | rn2native pr harvest <pr> [--open]");
};

// --- escalate ----------------------------------------------------------------------------

/** An escalation note's limit: the PR body and the summary show it on one line. */
export const NOTE_MAX = 300;

export const escalate = (args: string[]): Result => {
  const usage = `rn2native escalate <run-id> --reason <${ESCALATION_CODES.join("|")}> --note "<one line, at most ${NOTE_MAX} characters>" [--dry-run]`;
  const { options, flags, positional } = parseArgs(args, ["reason", "note"], ["dry-run"]);
  if (positional.length !== 1 || !options.reason || !options.note) throw new UsageError(usage);
  if (!ESCALATION_CODES.includes(options.reason)) throw new UsageError(usage);
  if (/\n/.test(options.note) || options.note.length > NOTE_MAX)
    throw new UsageError(`--note is one line, at most ${NOTE_MAX} characters (yours: ${options.note.length}${/\n/.test(options.note) ? ", with line breaks" : ""}); details go in the run's evidence`);
  const { root, run: started } = findRun(positional[0]);
  const note = redact(options.note, accountSecrets());
  const last = lastGateResult(root, started.run_id);
  const record = {
    run_id: started.run_id,
    feature: started.feature,
    checkpoint: started.checkpoint,
    platform: started.platform,
    reason: options.reason,
    note,
    last_gate: last ? { status: last.status, gate: last.gate ?? null, failures: last.failures.slice(0, 5) } : null,
    at: new Date().toISOString(),
  };
  const path = join("evidence/runs", started.run_id, "escalation.json");
  writeArtifact(join(root, path), JSON.stringify(record, null, 2));
  // Plan, tests and scaffold runs have no device and no checkpoint to summarize.
  const isCheckpoint = (started.kind ?? "checkpoint") === "checkpoint";
  const released = started.device ? releaseLock(started.device) : false;
  const where = isCheckpoint
    ? `at **${started.checkpoint}** on **${started.platform}**`
    : `in ${started.kind}${started.checkpoint ? ` for **${started.checkpoint}**` : ""}${started.platform ? ` on **${started.platform}**` : ""}`;

  const uncommitted = git(root, "status", "--porcelain=v1").stdout.replace(/\s+$/, "");
  const body = redact(
    [
      `\`${started.feature}\` stopped ${where}: \`${options.reason}\`.`,
      "",
      `> ${note}`,
      "",
      last ? `Last gate: ${last.status}${last.gate ? ` at \`${last.gate}\`` : ""}.${last.failures.length ? "\n\n" + last.failures.slice(0, 5).map((f) => `- \`${f.id}\`: ${f.message}`).join("\n") : ""}` : "No gate has run.",
      "",
      uncommitted ? `Uncommitted in the worktree (not pushed):\n\n\`\`\`\n${uncommitted}\n\`\`\`` : "Nothing uncommitted in the worktree.",
      "",
      `Run \`${started.run_id}\`. Committed checkpoints are on the branch; the owner decides how to continue.`,
      "",
      "🤖 Opened by `rn2native escalate`; only the owner merges.",
    ].join("\n"),
    accountSecrets(),
  );
  const data = { escalation: path, reason: options.reason, released_device: released ? started.device : null };
  if (flags.has("dry-run")) return result("escalate", "PASS", [], { ...data, dry_run: true, body, url: null }, { run_id: started.run_id });

  // The stopped checkpoint's summary goes on the branch with the escalation (a committed
  // checkpoint keeps the summary it was committed with).
  if (isCheckpoint && !isCommitted(root, started.feature, started.checkpoint, started.platform)) {
    const summary = writeSummary(root, started);
    commitPaths(root, [summary], `escalate: ${started.feature} ${started.checkpoint} ${started.platform}`, `Port-Escalation: ${started.feature}/${started.checkpoint}/${started.platform} ${options.reason}`);
  }
  const branch = branchFor(started.feature);
  // A project kept only on this machine: the escalation is recorded, with its body beside it, for the
  // owner to read there.
  if (!hasRemote(root)) {
    writeArtifact(join(root, "evidence/runs", started.run_id, "escalation.md"), body);
    return result("escalate", "PASS", [], { ...data, url: null, local: true }, { run_id: started.run_id });
  }
  push(root, branch, false);
  const existing = openPr(root, branch);
  const url = existing
    ? (gh(root, ["pr", "comment", existing.url, "--body-file", "-"], body), existing.url)
    : gh(root, ["pr", "create", "--draft", "--base", "main", "--head", branch, "--title", `${started.feature}: escalated (${options.reason})`, "--body-file", "-"], body).split("\n").pop()!;
  return result("escalate", "PASS", [], { ...data, url }, { run_id: started.run_id });
};
