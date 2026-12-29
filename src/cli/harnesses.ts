// Which agent CLIs this machine has, and which one rn2native was started from.
//
// rn2native prefers no agent: a project's agents.json names its own (`default_adapter`, which
// `rn2native start` writes). Without one, the agent that launched rn2native is the natural choice
// (someone who asked Codex to start the port wants Codex to port it), else the only agent CLI
// installed. With several and no launcher, the choice is the operator's.
import { spawnSync } from "node:child_process";
import { basename } from "node:path";

/** The built-in adapters (adapters.ts), each named after its CLI. */
export const BUILT_IN_AGENTS = ["claude", "codex", "cursor", "opencode", "grok", "pi"] as const;

/** Each agent's program, where it isn't named like its adapter. */
export const AGENT_PROGRAMS: Record<string, string> = { cursor: "cursor-agent" };
const programOf = (agent: string) => AGENT_PROGRAMS[agent] ?? agent;

export const AGENT_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "OpenAI Codex",
  cursor: "Cursor CLI",
  opencode: "opencode (any provider it's set up for)",
  grok: "Grok Build CLI",
  pi: "pi (any OpenRouter model)",
};

/** The built-in agent CLIs on PATH. */
export const installedAgents = (onPath = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).status === 0): string[] =>
  BUILT_IN_AGENTS.filter((name) => onPath(programOf(name)));

/** A process's parent and command line, or null once there's none. */
type Proc = { ppid: number; args: string };
const psLookup = (pid: number): Proc | null => {
  const out = spawnSync("ps", ["-o", "ppid=", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  const match = /^\s*(\d+)\s+(.*)$/.exec(out.stdout.trim());
  return out.status === 0 && match ? { ppid: Number(match[1]), args: match[2] } : null;
};

/** The agent a command line runs: its program, or the script a runtime (node, bun) runs. */
export const agentOf = (args: string): string | null => {
  const [program, script] = args.split(/\s+/);
  for (const part of [program, script]) {
    const name = basename(part ?? "").replace(/\.(js|mjs|cjs|ts)$/, "");
    const agent = BUILT_IN_AGENTS.find((a) => programOf(a) === name);
    if (agent) return agent;
  }
  return null;
};

/** The agent CLI among rn2native's ancestor processes: the one it was started from, if any. */
export const launchedFrom = (pid = process.ppid, lookup = psLookup): string | null => {
  for (let depth = 0, current = pid; depth < 30 && current > 1; depth++) {
    const proc = lookup(current);
    if (!proc) return null;
    const agent = agentOf(proc.args);
    if (agent) return agent;
    current = proc.ppid;
  }
  return null;
};

/** The adapter to use when the project names none: the launching agent, else the only one installed. */
export const detectedAgent = (launcher = launchedFrom(), installed = installedAgents()): string | null =>
  launcher ?? (installed.length === 1 ? installed[0] : null);
