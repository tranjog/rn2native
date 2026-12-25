// Panel choices (owner 2026-11-28): a worker's escalation that a choice can settle doesn't wait for
// the owner. `rn2native run` puts it to a panel of agents on different models (port-panel): one proposes
// options and recommends one, two others vote, and the majority's option is taken (the
// recommendation when no option has a majority). A writer applies a `relock` or `plan` option to the
// locked files or the plan only, and `rn2native` itself relocks the tests or checks the plan; a `port`
// option is guidance for the next run of the step that escalated: the port agent, or the tests
// agent, whose checkpoint tests aren't locked yet, so a change to them is guidance, not a relock. Each choice is recorded in plans/<feature>.choices
// (only `rn2native` commits it, Port-Choice) and listed in the PR for the owner to confirm. The owner's own
// actions stay theirs: approving decisions, rejecting findings, and high-risk escalations.

import { ghRun } from "./gh.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RATE_LIMIT_RETRIES, agentRun, rateLimited, waitRateLimit } from "./agent.ts";
import { lockPath, planPath, readLock } from "./lock.ts";
import { commitPaths, planCheck } from "./plan.ts";
import { withRepoLock } from "./repolock.ts";
import { type Failure, type Result, Stop, result } from "./result.ts";
import { testsRelock } from "./tests.ts";
import { run, stamp, writeArtifact } from "./util.ts";

/** The escalation reasons a panel settles; the rest (high-risk, infra, no-progress) stop the run as before. */
export const PANEL_REASONS = ["protected-change", "architecture", "reference-unclear", "review-dispute", "bug-parity"];
export const ACTIONS = ["relock", "plan", "port"] as const;
export type Action = (typeof ACTIONS)[number];

/** .rn2native/agents.json roles: the proposer, then the voters, each on a different model; the writer applies. */
export const PROPOSER = "panel-proposer";
export const VOTERS = ["panel-voter-a", "panel-voter-b"];
export const WRITER = "panel-writer";

/** Choices on one checkpoint and platform before its next escalation stops the run for the owner. */
export const MAX_CHOICES_PER_SCOPE = 3;
const CHANGE_MAX = 2000;

export type PanelOption = { id: string; action: Action; title: string; change: string; files: string[]; keeps_checks: boolean; why: string };
export type Proposal = { schema: "rn2native-panel/1"; kind: "proposal"; summary: string; options: PanelOption[]; recommended: string; owner_only: boolean };
export type Vote = { schema: "rn2native-panel/1"; kind: "vote"; vote: string; why: string; concerns: string };

export type Escalation = {
  run_id: string;
  checkpoint: string;
  platform: "ios" | "android";
  reason: string;
  note: string;
  url: string | null;
  /** The step whose worker escalated (the packet's `step`): a tests agent's checkpoint tests aren't locked yet. */
  step?: "tests" | "port";
};

export type Choice = {
  id: string;
  at: string;
  checkpoint: string;
  platform: string;
  escalation: { run_id: string; reason: string; note: string; url: string | null };
  summary: string;
  options: PanelOption[];
  recommended: string;
  votes: Array<{ role: string; model: string; vote: string | null; why: string; concerns: string }>;
  chosen: string;
  rule: "majority" | "recommended";
  /** The commits that applied it: relocks, the plan check. Empty for a `port` option. */
  commits: string[];
};

export const choicesPath = (feature: string) => `plans/${feature}.choices`;

export const readChoices = (root: string, feature: string): Choice[] => {
  const path = join(root, choicesPath(feature));
  return existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as { choices: Choice[] }).choices ?? []) : [];
};

/** The last rn2native-panel/1 JSON of `kind` in a model's output, as extractReview finds rn2native-review/1. */
export const extractPanel = (output: string, kind: "proposal" | "vote"): unknown => {
  const end = output.lastIndexOf("}");
  for (let start = output.lastIndexOf("{", end); start >= 0; start = output.lastIndexOf("{", start - 1)) {
    try {
      const parsed = JSON.parse(output.slice(start, end + 1));
      if (parsed?.schema === "rn2native-panel/1" && parsed.kind === kind) return parsed;
    } catch {
      // keep looking further back
    }
  }
  return null;
};

/** A proposal's problems: each option's action, its files (locked files for relock, the plan for plan, none for port). */
export const validateProposal = (value: unknown, feature: string, lockedFiles: Set<string>): { proposal: Proposal | null; errors: string[] } => {
  const p = value as Proposal | null;
  if (!p) return { proposal: null, errors: ["no rn2native-panel/1 proposal JSON in the answer"] };
  const errors: string[] = [];
  const options = Array.isArray(p.options) ? p.options : [];
  if (options.length < 1 || options.length > 4) errors.push("options: one to four");
  const ids = options.map((o) => o?.id);
  if (new Set(ids).size !== ids.length) errors.push("options: ids must be unique");
  for (const o of options) {
    const at = `option ${o?.id ?? "?"}`;
    if (!o || typeof o.id !== "string" || !o.id) {
      errors.push(`${at}: id`);
      continue;
    }
    if (!ACTIONS.includes(o.action)) errors.push(`${at}: action is relock, plan or port`);
    if (typeof o.title !== "string" || !o.title.trim() || o.title.includes("\n")) errors.push(`${at}: title is one line`);
    if (typeof o.change !== "string" || !o.change.trim() || o.change.length > CHANGE_MAX) errors.push(`${at}: change is required, at most ${CHANGE_MAX} characters`);
    const files = Array.isArray(o.files) ? o.files : null;
    if (!files) errors.push(`${at}: files is a list`);
    else if (o.action === "relock" && (!files.length || files.some((f) => !lockedFiles.has(f))))
      errors.push(
        `${at}: a relock's files are locked files of ${feature} (packet locked_files): ${files.filter((f) => !lockedFiles.has(f)).join(", ") || "none given"}; a file the worker is still writing (a tests step's own tests and flow) takes a port option, guidance for its next run`,
      );
    else if (o.action === "plan" && (files.length !== 1 || files[0] !== planPath(feature))) errors.push(`${at}: a plan option's files are [${planPath(feature)}]`);
    else if (o.action === "port" && files.length) errors.push(`${at}: a port option changes no protected file (files: [])`);
  }
  if (!ids.includes(p.recommended)) errors.push("recommended names one of the options");
  return errors.length ? { proposal: null, errors } : { proposal: { ...p, owner_only: p.owner_only === true, summary: String(p.summary ?? "") }, errors };
};

/** The option the panel takes: the one most of the panel (the proposer's recommendation counts as its vote) chose, else the recommendation. */
export const tally = (recommended: string, votes: Array<string | null>): { chosen: string; rule: Choice["rule"]; counts: Record<string, number> } => {
  const all = [recommended, ...votes.filter((v): v is string => !!v)];
  const counts: Record<string, number> = {};
  for (const v of all) counts[v] = (counts[v] ?? 0) + 1;
  const panel = 1 + votes.length;
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return top && top[1] * 2 > panel ? { chosen: top[0], rule: "majority", counts } : { chosen: recommended, rule: "recommended", counts };
};

/** Every file the feature's lock holds (tests and checkpoint flows), with the scopes that lock it. */
export const lockedScopes = (root: string, feature: string): Map<string, string[]> => {
  const scopes = new Map<string, string[]>();
  for (const [key, locked] of Object.entries(readLock(root, feature).tests))
    for (const file of Object.keys(locked.files)) scopes.set(file, [...(scopes.get(file) ?? []), key]);
  return scopes;
};

/** A port or tests prompt's guidance from the choices made on its checkpoint and platform. */
export const guidanceFor = (choices: Choice[], checkpoint: string, platform: string): string => {
  const mine = choices.filter((c) => c.checkpoint === checkpoint && c.platform === platform);
  if (!mine.length) return "";
  return [
    "",
    "The panel settled this checkpoint's earlier escalations; work from its choices:",
    ...mine.map((c) => {
      const o = c.options.find((x) => x.id === c.chosen)!;
      return `- ${c.id} (${c.escalation.reason}: ${c.escalation.note}): ${o.action} — ${o.title}. ${o.change}`;
    }),
  ].join("\n");
};

/** The escalation an agent step stopped on: its handoff's run, read from the run's escalation.json. */
export const escalationOf = (root: string, outcome: Result): Escalation | null => {
  if (outcome.status !== "BLOCKED" || !outcome.failures.some((f) => f.id === "escalated")) return null;
  const handoff = outcome.data?.handoff as { run_id?: string | null } | undefined;
  const runId = handoff?.run_id;
  if (!runId) return null;
  const path = join(root, "evidence/runs", runId, "escalation.json");
  if (!existsSync(path)) return null;
  const e = JSON.parse(readFileSync(path, "utf8")) as { checkpoint?: string; platform?: string; reason?: string; note?: string };
  if (!e.checkpoint || (e.platform !== "ios" && e.platform !== "android") || !e.reason) return null;
  const url = /: (https:\/\/\S+)$/.exec(outcome.failures.find((f) => f.id === "escalated")?.message ?? "")?.[1] ?? null;
  return { run_id: runId, checkpoint: e.checkpoint, platform: e.platform, reason: e.reason, note: e.note ?? "", url };
};

export type PanelDeps = {
  /** `rn2native agent run` with a role, in the feature's worktree: the model's output, or the failure. */
  agent: (role: string, prompt: string) => Result;
  relock: (args: string[]) => Result;
  planCheck: () => Result;
  /** Files whose contents differ from `before` (path → content, null for a file that was clean). */
  changed: () => string[];
  /** Puts a file back as it was: its content, or git's for a file that was clean. */
  restore: (path: string, content: string | null) => void;
  /** The worktree's uncommitted files and their contents, before the writer runs. */
  dirty: () => Map<string, string | null>;
  commit: (paths: string[], subject: string, trailer: string) => string | null;
  /** Runs a protected file's write and its commit as one step for the other lane (the repo lock). */
  locked: <T>(body: () => T) => T;
  comment: (url: string, body: string) => void;
  /** Waits out a model provider's rate limit before retry `retry` (1-based); none in tests. */
  waitRateLimit?: (retry: number) => void;
};

export type PanelOutcome = { settled: true; choice: Choice } | { settled: false; failures: Failure[] };

const ask = <T>(deps: PanelDeps, role: string, base: string, parse: (output: string) => { value: T | null; errors: string[] }): { value: T | null; model: string; failures: Failure[] } => {
  let prompt = base;
  let errors: string[] = [];
  let model = "";
  let waits = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const out = deps.agent(role, prompt);
    model = String(out.data?.model ?? "");
    // The provider turned the call away for now: wait it out and ask again, not as an attempt.
    if (rateLimited(out) && waits < RATE_LIMIT_RETRIES) {
      deps.waitRateLimit?.(++waits);
      attempt--;
      continue;
    }
    if (out.status !== "PASS") return { value: null, model, failures: out.failures.map((f) => ({ ...f, message: `panel ${role}: ${f.message}` })) };
    const parsed = parse(String(out.data?.output ?? ""));
    if (parsed.value) return { value: parsed.value, model, failures: [] };
    errors = parsed.errors;
    prompt = `${base}\nYour previous answer was rejected: ${errors.join("; ")}. Answer again with only the rn2native-panel/1 JSON.`;
  }
  return { value: null, model, failures: [{ id: "panel-invalid", message: `panel ${role}: ${errors.join("; ")}` }] };
};

/**
 * The other platform's committed plan choice on the escalation's checkpoint, the latest, or null:
 * the plan both lanes share, which that panel already changed.
 */
const siblingPlanChoice = (root: string, feature: string, escalation: Escalation): Choice | null =>
  readChoices(root, feature)
    .filter((c) => c.checkpoint === escalation.checkpoint && c.platform !== escalation.platform && c.commits.length > 0)
    .filter((c) => c.options.find((o) => o.id === c.chosen)?.action === "plan")
    .at(-1) ?? null;

/**
 * Puts the escalation to the panel and applies its choice. Settled: the choice is recorded and
 * committed, and the run goes on. Not settled: the failures say why, and the run stops as before.
 */
export const settle = (root: string, feature: string, escalation: Escalation, deps: PanelDeps, now = new Date()): PanelOutcome => {
  const stop = (id: string, message: string): PanelOutcome => ({ settled: false, failures: [{ id, message }] });
  const choices = readChoices(root, feature);
  const scoped = choices.filter((c) => c.checkpoint === escalation.checkpoint && c.platform === escalation.platform);
  if (scoped.length >= MAX_CHOICES_PER_SCOPE)
    return stop("panel-exhausted", `the panel already settled ${scoped.length} escalations on ${escalation.checkpoint} ${escalation.platform}; this one is the owner's`);
  const scopes = lockedScopes(root, feature);
  const dir = join("evidence/.rn2native/panel", `${feature}-${escalation.checkpoint}-${escalation.platform}-${stamp()}`);
  const packetPath = join(dir, "packet.json");
  writeArtifact(
    join(root, packetPath),
    JSON.stringify(
      {
        feature,
        checkpoint: escalation.checkpoint,
        platform: escalation.platform,
        escalation: { reason: escalation.reason, note: escalation.note },
        // A tests step's own tests and flow aren't locked yet: the worker writes them (port guidance).
        step: escalation.step ?? "port",
        run: join("evidence/runs", escalation.run_id),
        summary: `evidence/${feature}/${escalation.checkpoint}/${escalation.platform}/summary.md`,
        plan: planPath(feature),
        lock: lockPath(feature),
        locked_files: [...scopes.keys()].sort(),
        earlier_choices: scoped.map((c) => ({ id: c.id, reason: c.escalation.reason, note: c.escalation.note, chosen: c.options.find((o) => o.id === c.chosen) })),
        reference: "reference/rn/",
      },
      null,
      2,
    ),
  );

  const proposed = ask<Proposal>(deps, PROPOSER, `propose: the packet is ${packetPath}`, (output) => {
    const v = validateProposal(extractPanel(output, "proposal"), feature, new Set(scopes.keys()));
    return { value: v.proposal, errors: v.errors };
  });
  if (!proposed.value) return { settled: false, failures: proposed.failures };
  const proposal = proposed.value;
  if (proposal.owner_only) return stop("panel-owner-only", `the panel's proposer found no option without the owner's own action: ${proposal.summary}`);
  const proposalPath = join(dir, "proposal.json");
  writeArtifact(join(root, proposalPath), JSON.stringify(proposal, null, 2));

  const ids = new Set(proposal.options.map((o) => o.id));
  const votes = VOTERS.map((role) => {
    const asked = ask<Vote>(deps, role, `vote: the packet is ${packetPath} and the proposal ${proposalPath}`, (output) => {
      const v = extractPanel(output, "vote") as Vote | null;
      return v && ids.has(v.vote) ? { value: v, errors: [] } : { value: null, errors: [v ? `vote names one of ${[...ids].join(", ")}` : "no rn2native-panel/1 vote JSON in the answer"] };
    });
    // A voter that can't answer abstains: the panel goes on with the others.
    return { role, model: asked.model, vote: asked.value?.vote ?? null, why: asked.value?.why ?? asked.failures.map((f) => f.message).join("; "), concerns: asked.value?.concerns ?? "" };
  });
  const { chosen, rule, counts } = tally(proposal.recommended, votes.map((v) => v.vote));
  const option = proposal.options.find((o) => o.id === chosen)!;
  writeArtifact(join(root, dir, "votes.json"), JSON.stringify({ votes, chosen, rule, counts }, null, 2));

  const id = `${escalation.checkpoint}-${escalation.platform}-${scoped.length + 1}`;
  const tally_ = Object.entries(counts).map(([k, n]) => `${k}:${n}`).join(" ");
  const reason = `Panel choice ${feature}/${id} (${tally_}, ${rule}): ${option.title}`.slice(0, 400);
  const commits: string[] = [];

  if (option.action !== "port") {
    const before = deps.dirty();
    const written = deps.agent(WRITER, `apply: the packet is ${packetPath}; the chosen option is ${JSON.stringify(option)}`);
    if (written.status !== "PASS") return { settled: false, failures: written.failures.map((f) => ({ ...f, message: `panel writer: ${f.message}` })) };
    const changed = deps.changed();
    const allowed = new Set(option.files);
    // Anything the writer changed outside the option's files goes back as it was, but not the other
    // lane's work in progress (rn2native run --parallel): it changes files while the writer runs, too.
    const outside = changed.filter((f) => !allowed.has(f) && !otherLane(f, escalation.platform));
    for (const f of outside) deps.restore(f, before.get(f) ?? null);
    const applied = changed.filter((f) => allowed.has(f));
    // Both lanes share the checkpoint's plan (rn2native run --parallel): when both escalate the same plan gap,
    // the other lane's panel may have written and committed the fix while this one ran, leaving its
    // writer nothing to change. That committed plan choice is this one's change.
    const sibling = applied.length || option.action !== "plan" ? null : siblingPlanChoice(root, feature, escalation);
    if (sibling) commits.push(...sibling.commits);
    else if (!applied.length) return stop("panel-unapplied", `the panel writer changed none of ${option.files.join(", ")} for option ${option.id}`);
    else if (option.action === "relock") {
      const keys = [...new Set(applied.flatMap((f) => scopes.get(f) ?? []))];
      for (const key of keys) {
        const [checkpoint, platform] = key.split("/");
        const relocked = deps.relock([feature, checkpoint, platform, "--reason", reason]);
        if (relocked.status !== "PASS") return { settled: false, failures: relocked.failures.map((f) => ({ ...f, message: `panel relock of ${key}: ${f.message}` })) };
        if (typeof relocked.data?.commit === "string") commits.push(relocked.data.commit);
      }
    } else {
      const checked = deps.planCheck();
      if (checked.status !== "PASS") return { settled: false, failures: checked.failures.map((f) => ({ ...f, message: `panel plan check: ${f.message}` })) };
      if (typeof checked.data?.commit === "string") commits.push(checked.data.commit);
    }
  }

  const choice: Choice = {
    id,
    at: now.toISOString(),
    checkpoint: escalation.checkpoint,
    platform: escalation.platform,
    escalation: { run_id: escalation.run_id, reason: escalation.reason, note: escalation.note, url: escalation.url },
    summary: proposal.summary,
    options: proposal.options,
    recommended: proposal.recommended,
    votes,
    chosen,
    rule,
    commits,
  };
  // Read again: the other lane's panel may have recorded a choice while this one ran. The write and
  // its commit hold the repo lock, so the other lane's integrity gate never sees it uncommitted.
  deps.locked(() => {
    writeFileSync(join(root, choicesPath(feature)), `${JSON.stringify({ schema: "rn2native-choices/1", feature, choices: [...readChoices(root, feature), choice] }, null, 2)}\n`);
    deps.commit([choicesPath(feature)], `choice: ${feature} ${escalation.checkpoint} ${escalation.platform}: ${option.title}`.slice(0, 120), `Port-Choice: ${feature}/${escalation.checkpoint}/${escalation.platform} ${id}`);
  });
  if (escalation.url)
    deps.comment(escalation.url, `Settled by the panel (\`${id}\`, ${tally_}, ${rule}): **${option.title}** (${option.action}). The run goes on; confirm it in the PR's Panel choices.\n\n🤖 Posted by \`rn2native run\`'s panel.`);
  return { settled: true, choice };
};

/** The real dependencies, in the feature's worktree. */
/**
 * In a lane of `rn2native run --parallel` (RN2NATIVE_LANE), a file outside this lane's platform directory and
 * plans/: the other lane may be writing it, so the panel never puts it back.
 */
export const otherLane = (path: string, platform: string, lane = process.env.RN2NATIVE_LANE): boolean =>
  !!lane && !path.startsWith(`${platform}/`) && !path.startsWith("plans/");

export const panelDeps = (root: string, feature: string): PanelDeps => {
  const git = (args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 2 });
  const porcelain = () =>
    git(["status", "--porcelain=v1", "-uall"])
      .stdout.split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3).replace(/^.* -> /, ""));
  const read = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  let before = new Map<string, string | null>();
  return {
    agent: (role, prompt) => {
      try {
        return agentRun(["--skill", "port-panel", "--role", role, "--prompt", prompt], root);
      } catch (error) {
        if (error instanceof Stop) return result("agent run", error.status, [error.failure]);
        throw error;
      }
    },
    relock: (args) => {
      try {
        return testsRelock(args);
      } catch (error) {
        if (error instanceof Stop) return result("tests relock", error.status, [error.failure]);
        throw error;
      }
    },
    planCheck: () => planCheck(feature),
    waitRateLimit,
    dirty: () => {
      before = new Map(porcelain().map((p) => [p, read(p)]));
      return before;
    },
    changed: () => porcelain().filter((p) => !before.has(p) || before.get(p) !== read(p)),
    restore: (path, content) => {
      if (content !== null) writeFileSync(join(root, path), content);
      else if (git(["ls-files", "--error-unmatch", path]).status === 0) git(["checkout", "--", path]);
      else run("rm", ["-f", "--", path], { cwd: root, timeoutMinutes: 1 });
    },
    commit: (paths, subject, trailer) => commitPaths(root, paths, subject, trailer),
    locked: (body) => withRepoLock(root, body),
    comment: (url, body) => {
      ghRun(["pr", "comment", url, "--body", body], { cwd: root, timeoutMinutes: 2 });
    },
  };
};
