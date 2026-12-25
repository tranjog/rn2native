// rn2native agent run --skill <name> [--role <role>] --prompt <text>
//
// Starts one agent worker for a skill (TOOLING_CONTRACT §2). The role comes from `skills` in
// .rn2native/agents.json unless --role overrides it (only the review gate does); its adapter (the
// agent CLI: adapters.ts), model and tool set come from `roles`. The prompt passes a redaction check
// first: nothing secret goes to a model (AGENTS.md). A read-only role's run fails if it changed the
// worktree, whatever its adapter enforces itself.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, findSecrets } from "./account.ts";
import { type CommandAdapterConfig, type Enforcement, type ToolSet, adapterFor } from "./adapters.ts";
import { HANDOFF_ENV, judge, readLog } from "./handoff.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, config, parseArgs, run, stamp, writeArtifact } from "./util.ts";
import { TOOL, configFile } from "../home.ts";

export type Role = { adapter?: string; model?: string; tools?: string; transport?: string };

export type AgentsConfig = {
  schema: "rn2native-agents/2" | "rn2native-agents/1";
  /** The adapter of a role that names none (/2); `claude`, `codex`, `pi` or one in `adapters`. */
  default_adapter?: string;
  /** Command adapters for agent CLIs that aren't built in (/2). */
  adapters?: Record<string, CommandAdapterConfig>;
  /** /1 only: one command template for every role, with the tool list per set in `tools`. */
  harness?: { command: string[] };
  tools?: Record<string, string>;
  roles: Record<string, Role>;
  skills: Record<string, string>;
};

/**
 * A /1 config (one harness template for every role) as /2: the template becomes the command adapter
 * `harness`, run exactly as written. Its {skill} (the skill's directory) and {name} placeholders are
 * renamed, and attachments go in as `@<file>` after its `--` (else at the end), as /1 sent them.
 */
export const upgradeAgents = (agents: AgentsConfig): AgentsConfig => {
  if (agents.schema !== "rn2native-agents/1" || !agents.harness) return agents;
  const renamed = agents.harness.command.map((part) => part.replace(/\{skill\}/g, "{skill_dir}").replace(/\{name\}/g, "{skill}"));
  const split = renamed.indexOf("--");
  const command = split >= 0 ? [...renamed.slice(0, split + 1), "{@attachments...}", ...renamed.slice(split + 1)] : [...renamed, "{@attachments...}"];
  const tools = { write: agents.tools?.write, "read-only": agents.tools?.["read-only"] } as Record<ToolSet, string>;
  return { ...agents, schema: "rn2native-agents/2", default_adapter: "harness", adapters: { ...agents.adapters, harness: { command, tools, enforcement: "tools" } } };
};

/**
 * Minutes a worker may go without its transcript or command log changing. A healthy worker's longest
 * gap between commands, gate included, was 37 minutes (evidence/agent, 2026-11-20..28); every stall
 * was over 45.
 */
export const DEFAULT_STALL_MINUTES = 45;

export const loadAgents = (path = process.env.RN2NATIVE_AGENTS_CONFIG ?? configFile("agents.json")): AgentsConfig => upgradeAgents(JSON.parse(readFileSync(path, "utf8")));

/** A role is unset while its model is empty or a placeholder such as `<model>` or `TODO`. */
export const isPlaceholder = (model: string | undefined) => !model || /^<.*>$|TODO|TBD|placeholder/i.test(model);

export type Resolved = {
  skill: string;
  role: string;
  adapter: string;
  model: string;
  provider: string;
  tools: ToolSet;
  enforcement: Enforcement;
  command: string[];
};

/** `attachments` are files sent with the prompt (screenshots for the vision role); each adapter passes them its own way. */
export const resolve = (agents: AgentsConfig, skill: string, roleOverride: string | undefined, prompt: string, dir?: string, attachments: string[] = []): Resolved => {
  const config = upgradeAgents(agents);
  const role = roleOverride ?? config.skills[skill];
  if (!role) throw new Stop("BLOCKED", { id: "skill-unmapped", message: `skill ${skill} has no role in .rn2native/agents.json "skills"` });
  const entry = config.roles[role];
  if (!entry) throw new UsageError(`unknown role ${role}`);
  if (entry.transport) throw new UsageError(`role ${role} uses ${entry.transport}, not an agent adapter`);
  if (isPlaceholder(entry.model)) throw new Stop("BLOCKED", { id: "role-unset", message: `role ${role} has no model yet in .rn2native/agents.json` });
  const tools = entry.tools;
  if (tools !== "write" && tools !== "read-only") throw new UsageError(`role ${role}: "tools" must be "write" or "read-only"`);
  const adapterName = entry.adapter ?? config.default_adapter;
  if (!adapterName) throw new UsageError(`role ${role} names no adapter, and agents.json has no "default_adapter"`);
  const adapter = adapterFor(adapterName, config.adapters);
  const skillDir = join(TOOL, "skills", skill);
  if (!existsSync(join(skillDir, "SKILL.md"))) throw new UsageError(`no skill at skills/${skill}/SKILL.md in rn2native`);
  const command = adapter.command({ model: entry.model!, skill, skillDir, toolSet: tools, prompt, dir: dir ?? "", attachments });
  return { skill, role, adapter: adapter.name, model: entry.model!, provider: adapter.provider(entry.model!), tools, enforcement: adapter.enforcement, command };
};

/** The worktree's state a read-only run must leave as it was: HEAD and every changed or untracked path outside evidence/. */
export const worktreeState = (cwd: string): string => {
  const head = run("git", ["-C", cwd, "rev-parse", "HEAD"], { timeoutMinutes: 1 }).stdout.trim();
  const status = run("git", ["-C", cwd, "status", "--porcelain=v1", "-uall"], { timeoutMinutes: 2 }).stdout;
  const paths = status.split("\n").filter((line) => line.trim() && !line.slice(3).startsWith("evidence/"));
  return [head, ...paths.sort()].join("\n");
};

/** What a read-only run changed: the status lines in `after` that weren't in `before`, or HEAD's move. */
export const readOnlyChanges = (before: string, after: string): string[] => {
  const [headBefore, ...was] = before.split("\n");
  const [headAfter, ...now] = after.split("\n");
  const seen = new Set(was);
  return [...(headBefore !== headAfter ? [`HEAD moved ${headBefore.slice(0, 8)} → ${headAfter.slice(0, 8)}`] : []), ...now.filter((line) => !seen.has(line))];
};

// Redaction (AGENTS.md: never send tokens, passwords, real accounts or user progress): account.ts.

/** A model provider's "slow down" (HTTP 429, OpenRouter's "temporarily rate-limited upstream"), as pi reports it. */
const RATE_LIMITED = /\b429\b|rate[- ]?limit/i;
/** Times a step or a panel call waits out a rate limit and runs again before the failure stands. */
export const RATE_LIMIT_RETRIES = 3;
/** Whether `outcome` is an agent run the model's provider turned away for now (2026-12-14: a panel proposer's 429 stopped a lane). */
export const rateLimited = (outcome: Result): boolean => outcome.status === "INFRA" && outcome.failures.some((f) => RATE_LIMITED.test(f.message));
/** Waits out a rate limit before try `retry` (1-based): 2, 4, then 8 minutes. */
export const waitRateLimit = (retry: number): void => {
  spawnSync("sleep", [String(60 * 2 ** retry)]);
};

/** `cwd` is where the worker runs (the feature's worktree for reviews); by default the checkout rn2native runs from. */
export const agentRun = (args: string[], cwd = ROOT): Result => {
  const { options } = parseArgs(args, ["skill", "role", "prompt", "attach"]);
  if (!options.skill || !options.prompt) throw new UsageError("rn2native agent run --skill <name> [--role <role>] --prompt <text> [--attach <file,...>]");
  // A lane of `rn2native run --parallel` (RN2NATIVE_LANE) names its platform: both lanes may start the same skill in one second.
  const dir = join("evidence/agent", `${stamp()}-${options.skill}${process.env.RN2NATIVE_LANE ? `-${process.env.RN2NATIVE_LANE}` : ""}`);
  const absolute = join(ROOT, dir);
  const attachments = options.attach ? options.attach.split(",").filter(Boolean) : [];
  const resolved = resolve(loadAgents(), options.skill, options.role, options.prompt, absolute, attachments);
  const found = findSecrets(options.prompt, accountSecrets());
  if (found.length) throw new Stop("BLOCKED", { id: "redaction", message: `the prompt looks like it holds a secret (${[...new Set(found)].join(", ")}); nothing was sent` });

  writeArtifact(join(absolute, "prompt.txt"), options.prompt);
  // The command as run (the prompt passed the redaction check above), so a run can be replayed.
  writeArtifact(join(absolute, "command.json"), JSON.stringify(resolved.command, null, 2));
  const [command, ...rest] = resolved.command;
  // The worker's rn2native commands log their results to this run (handoff.ts). A fresh log per run.
  writeArtifact(join(absolute, "commands.jsonl"), "");
  // A worker whose transcript and command log stop changing has stalled (a hung gate, a model it
  // can't reach): it is stopped after agent_stall_minutes rather than at the deadline.
  const stallMinutes = config().agent_stall_minutes ?? DEFAULT_STALL_MINUTES;
  const before = resolved.tools === "read-only" ? worktreeState(cwd) : null;
  const outcome = run(command, rest, {
    cwd,
    env: { ...process.env, [HANDOFF_ENV]: absolute },
    timeoutMinutes: config().agent_timeout_minutes,
    wallClock: true,
    idle: { watch: absolute, minutes: stallMinutes },
  });
  writeArtifact(join(absolute, "stdout.txt"), outcome.stdout);
  writeArtifact(join(absolute, "stderr.txt"), outcome.stderr);
  const data: Record<string, unknown> = {
    skill: resolved.skill,
    role: resolved.role,
    adapter: resolved.adapter,
    model: resolved.model,
    provider: resolved.provider,
    tools: resolved.tools,
    exit_code: outcome.status,
    ms: outcome.ms,
    output: outcome.stdout.trim(),
  };
  if (before !== null) {
    const changed = readOnlyChanges(before, worktreeState(cwd));
    if (changed.length)
      return result("agent run", "FAIL", [{ id: "read-only-violated", message: `the ${resolved.role} role is read-only, but the run (adapter ${resolved.adapter}) changed the worktree: ${changed.slice(0, 10).join("; ")}` }], data, { artifacts: dir });
  }

  if (outcome.missing) return result("agent run", "INFRA", [{ id: "harness-missing", message: `${command} not found: install it (adapter ${resolved.adapter}, docs/agents.md)` }], data, { artifacts: dir });
  if (outcome.stalled)
    return result("agent run", "INFRA", [{ id: "agent-stalled", message: `nothing changed in its transcript or command log for ${stallMinutes} minutes` }], data, { artifacts: dir });
  if (outcome.timedOut)
    return result("agent run", "INFRA", [{ id: "agent-timeout", message: `no result after ${config().agent_timeout_minutes} minutes` }], data, { artifacts: dir });
  if (outcome.status !== 0)
    return result("agent run", "INFRA", [{ id: "agent-failed", message: `${command} exited ${outcome.status}: ${outcome.stderr.trim().split("\n").pop() ?? ""}` }], data, { artifacts: dir });
  // A workflow skill's status is what its commands did, never the model's word for it.
  const verdict = judge(resolved.skill, readLog(absolute));
  if (!verdict) return result("agent run", "PASS", [], data, { artifacts: dir });
  writeArtifact(join(absolute, "handoff.json"), JSON.stringify(verdict.handoff, null, 2));
  return result("agent run", verdict.status, verdict.failures, { ...data, handoff: verdict.handoff }, { artifacts: dir });
};
