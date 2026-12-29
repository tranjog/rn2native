// Skill handoffs (tooling-contract.md §2, `rn2native agent run`).
//
// `rn2native agent run` gives its worker RN2NATIVE_AGENT_RUN, the absolute path of the run's evidence folder.
// Every rn2native command the worker runs appends its result to <that folder>/commands.jsonl
// (main.ts). When the worker exits, the run's status comes from that log, not from the model's
// exit code or its prose: a workflow skill has done its job only when its defining command passed.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Failure, Result, Status } from "./result.ts";
import { ROOT, run } from "./util.ts";

export const HANDOFF_ENV = "RN2NATIVE_AGENT_RUN";

/** The command whose PASS completes each workflow skill. Other skills (review, harvest, device,
 *  visual) are checked by the command that runs them, so `agent run` doesn't judge them. */
export const DEFINING: Record<string, string[]> = {
  "port-plan": ["plan check"],
  "port-scaffold": ["scaffold verify"],
  "port-tests": ["tests lock"],
  "port-implement": ["checkpoint commit", "pr open"],
};

/** One logged command: its result without the bulk (logs, outputs), so the log stays small. */
export type LoggedCommand = {
  at: string;
  command: string;
  status: Status;
  run_id?: string;
  failures: Failure[];
  data: Record<string, unknown>;
};

const KEPT = ["commit", "worktree", "branch", "feature", "checkpoint", "platform", "next_checkpoint", "url", "reason", "summary_path", "plan", "dry_run"];

/** Appends a command's result to the agent run's log, when one is running (main.ts). */
export const logCommand = (output: Result, env = process.env) => {
  const dir = env[HANDOFF_ENV];
  if (!dir || !existsSync(dir)) return;
  const data = Object.fromEntries(Object.entries(output.data ?? {}).filter(([key]) => KEPT.includes(key)));
  const entry: LoggedCommand = {
    at: new Date().toISOString(),
    command: output.command,
    status: output.status,
    ...(output.run_id ? { run_id: output.run_id } : {}),
    failures: output.failures.slice(0, 3),
    data,
  };
  appendFileSync(join(dir, "commands.jsonl"), `${JSON.stringify(entry)}\n`);
};

export const readLog = (dir: string): LoggedCommand[] => {
  const path = join(dir, "commands.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LoggedCommand];
      } catch {
        return [];
      }
    });
};

/** rn2native-handoff/1: what a skill run left for the next step. */
export type Handoff = {
  schema: "rn2native-handoff/1";
  skill: string;
  status: Status;
  command: string | null;
  run_id: string | null;
  commit: string | null;
  data: Record<string, unknown>;
  commands: number;
};

export type Judgement = { status: Status; failures: Failure[]; handoff: Handoff };

const handoffOf = (skill: string, status: Status, entry: LoggedCommand | undefined, commands: number): Handoff => ({
  schema: "rn2native-handoff/1",
  skill,
  status,
  command: entry?.command ?? null,
  run_id: entry?.run_id ?? null,
  commit: typeof entry?.data.commit === "string" ? entry.data.commit : null,
  data: entry?.data ?? {},
  commands,
});

/**
 * The run's outcome from its command log, in this order:
 * 1. an `escalate` that passed: BLOCKED `escalated` (the skill stopped on purpose);
 * 2. the skill's defining command passed: PASS;
 * 3. the last command was BLOCKED (e.g. `reference-uncaptured`, which the owner resolves): BLOCKED;
 * 4. anything else, including no command at all: FAIL `skill-not-completed`.
 * Null for skills without a defining command.
 */
export const judge = (skill: string, log: LoggedCommand[], commitExists: (sha: string) => boolean = gitHasCommit): Judgement | null => {
  const defining = DEFINING[skill];
  if (!defining) return null;
  // A --dry-run escalation or PR changes nothing, so it completes nothing.
  const real = log.filter((e) => e.data.dry_run !== true);
  const escalation = real.findLast((e) => e.command === "escalate" && e.status === "PASS");
  if (escalation)
    return {
      status: "BLOCKED",
      failures: [{ id: "escalated", message: `the skill escalated${escalation.data.reason ? ` (${escalation.data.reason})` : ""}${escalation.data.url ? `: ${escalation.data.url}` : ""}` }],
      handoff: handoffOf(skill, "BLOCKED", escalation, log.length),
    };
  const done = real.findLast((e) => defining.includes(e.command) && e.status === "PASS");
  if (done) {
    const commit = typeof done.data.commit === "string" ? done.data.commit : null;
    if (commit && !commitExists(commit))
      return { status: "FAIL", failures: [{ id: "handoff-unverified", message: `${done.command} reported commit ${commit.slice(0, 12)}, which doesn't exist` }], handoff: handoffOf(skill, "FAIL", done, log.length) };
    return { status: "PASS", failures: [], handoff: handoffOf(skill, "PASS", done, log.length) };
  }
  const last = log.at(-1);
  if (last?.status === "BLOCKED")
    return { status: "BLOCKED", failures: last.failures.length ? last.failures : [{ id: "blocked", message: `${last.command} is BLOCKED` }], handoff: handoffOf(skill, "BLOCKED", last, log.length) };
  const message = last
    ? `${skill} ended without ${defining.join(" or ")} passing; its last command was ${last.command} (${last.status})`
    : `${skill} ran no rn2native command: the model answered without doing the skill`;
  return { status: "FAIL", failures: [{ id: "skill-not-completed", message }], handoff: handoffOf(skill, "FAIL", last, log.length) };
};

/** Worktrees share the object store, so the main checkout sees every feature branch's commits. */
const gitHasCommit = (sha: string) => run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: ROOT, timeoutMinutes: 1 }).status === 0;
