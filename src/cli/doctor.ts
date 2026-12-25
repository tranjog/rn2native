// rn2native doctor: the tools rn2native needs, their versions and the versions required.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type AgentsConfig, loadAgents } from "./agent.ts";
import { type Failure, type Result, result } from "./result.ts";
import { injectedStatus } from "./secrets.ts";
import { ROOT, config, run } from "./util.ts";

export type Tool = {
  name: string;
  /** What needs it, so a missing tool's impact is clear. */
  needed_for: string;
  /** Command and args that print the version. */
  probe: [string, ...string[]];
  /** Pulls the version out of the probe's output. */
  version: RegExp;
  /** Required version prefix, or null for any. */
  required: string | null;
  hint: string;
  /** A speed-up rn2native falls back from when it's missing: reported, but not a failure. */
  optional?: true;
};

/** Versions pinned in mise.toml, e.g. { node: "24", ktlint: "1.8.0" }. */
export const misePins = (toml = readFileSync(join(ROOT, "mise.toml"), "utf8")): Record<string, string> =>
  Object.fromEntries([...toml.matchAll(/^([\w-]+)\s*=\s*"([^"]+)"/gm)].map(([, name, version]) => [name, version]));

const viaMise = (name: string, ...args: string[]): [string, ...string[]] => ["mise", "exec", "--", name, ...args];

export const tools = (pins = misePins()): Tool[] => [
  { name: "node", needed_for: "tooling", probe: ["node", "--version"], version: /v(\d+\.\d+\.\d+)/, required: pins.node ?? null, hint: "mise install" },
  { name: "mise", needed_for: "tool pins", probe: ["mise", "--version"], version: /^(\d+\.\d+\.\d+)/, required: null, hint: "brew install mise" },
  { name: "git", needed_for: "worktrees, PRs", probe: ["git", "--version"], version: /(\d+\.\d+\.\d+)/, required: null, hint: "xcode-select --install" },
  { name: "gh", needed_for: "rn2native pr", probe: ["gh", "--version"], version: /(\d+\.\d+\.\d+)/, required: null, hint: "brew install gh, then gh auth login" },
  { name: "ktlint", needed_for: "rn2native lint", probe: viaMise("ktlint", "--version"), version: /(\d+\.\d+\.\d+)/, required: pins.ktlint ?? null, hint: "mise install" },
  { name: "swiftlint", needed_for: "rn2native lint", probe: viaMise("swiftlint", "version"), version: /(\d+\.\d+\.\d+)/, required: pins.swiftlint ?? null, hint: "mise install" },
  // rn2native ci's Swift lint and builds use this toolchain; swift-format comes with it.
  { name: "swift", needed_for: "iOS builds, swift-format", probe: ["swift", "--version"], version: /Swift version (\d+\.\d+(?:\.\d+)?)/, required: "6.4", hint: "install Xcode 27" },
  { name: "xcodebuild", needed_for: "iOS app builds", probe: ["xcodebuild", "-version"], version: /Xcode (\d+\.\d+(?:\.\d+)?)/, required: "27", hint: "install Xcode 27" },
  { name: "java", needed_for: "Android builds, ktlint", probe: ["java", "-version"], version: /version "(\d+[.\d]*)/, required: "17", hint: "brew install openjdk@17" },
  { name: "adb", needed_for: "Android devices", probe: ["adb", "version"], version: /version (\d+\.\d+\.\d+)/, required: null, hint: "install Android SDK platform-tools and add them to PATH" },
  { name: "maestro", needed_for: "flows, journey gate", probe: ["maestro", "--version"], version: /(\d+\.\d+\.\d+)\s*$/, required: null, hint: "curl -Ls https://get.maestro.mobile.dev | bash" },
  // The iOS secrets mask reads idb's accessibility tree (under 1 s) before `maestro hierarchy` (~15 s).
  { name: "idb", needed_for: "fast iOS secrets masks", probe: ["uv", "tool", "list"], version: /fb-idb v(\d+\.\d+\.\d+)/, required: null, hint: "uv tool install fb-idb", optional: true },
  { name: "idb_companion", needed_for: "fast iOS secrets masks", probe: ["idb_companion", "--version"], version: /"build_date":"([^"]+)"/, required: null, hint: "brew install facebook/fb/idb-companion", optional: true },
  ...agentTools(),
];

const AGENT_HINTS: Record<string, string> = {
  claude: "install Claude Code (docs/agents.md) and sign in with `claude`",
  codex: "install Codex (docs/agents.md) and sign in with `codex login`",
  pi: "install the pi harness (docs/agents.md) and set OPENROUTER_API_KEY",
};

/** The agent CLIs the project's roles use (.rn2native/agents.json): each adapter's program. */
export const agentTools = (agents?: AgentsConfig): Tool[] => {
  let config: AgentsConfig;
  try {
    config = agents ?? loadAgents();
  } catch {
    return [];
  }
  const names = new Set(Object.values(config.roles).flatMap((role) => (role.transport ? [] : [role.adapter ?? config.default_adapter ?? ""])).filter(Boolean));
  return [...names].map((name) => {
    const program = config.adapters?.[name]?.command[0] ?? name;
    return { name: program, needed_for: `agent roles on the ${name} adapter`, probe: [program, "--version"], version: /(\d+\.\d+(?:\.\d+)?)/, required: null, hint: AGENT_HINTS[name] ?? `install ${program} (agents.json "adapters".${name})` };
  });
};

/** A version satisfies a required prefix when it equals it or continues it with a dot. */
export const satisfies = (version: string, required: string | null) => required === null || version === required || version.startsWith(`${required}.`);

/** Free space on the volume holding `path`, in whole GB, or null when df can't tell. */
export const freeDiskGb = (path: string): number | null => {
  const df = run("df", ["-k", path], { timeoutMinutes: 1 });
  const kb = Number(df.stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  return df.status === 0 && Number.isFinite(kb) ? Math.floor(kb / 1024 / 1024) : null;
};

export const doctor = (list = tools()): Result => {
  const report = list.map((tool) => {
    const probe = run(tool.probe[0], tool.probe.slice(1), { timeoutMinutes: 1 });
    const output = `${probe.stdout}\n${probe.stderr}`.trim();
    const version = probe.status === 0 || output ? (output.match(tool.version)?.[1] ?? null) : null;
    const ok = version !== null && satisfies(version, tool.required);
    return { name: tool.name, version, required: tool.required, ok, needed_for: tool.needed_for, ...(tool.optional ? { optional: true } : {}), ...(ok ? {} : { hint: tool.hint }) };
  });
  const failures: Failure[] = report
    .filter((tool) => !tool.ok && !tool.optional)
    .map((tool) => ({
      id: tool.version === null ? "tool-missing" : "tool-version",
      message: `${tool.name} ${tool.version ?? "not found"}${tool.required ? `, needs ${tool.required}` : ""} (for ${tool.needed_for}): ${tool.hint}`,
    }));
  // Injected build values (set or not, never the values) and free disk: a build without the values
  // succeeds but lacks the SDKs those values unlock, and a full disk breaks builds with misleading errors (#40).
  const injected = { ios: injectedStatus("ios"), android: injectedStatus("android") };
  for (const [platform, keys] of Object.entries(injected))
    for (const [key, set] of Object.entries(keys))
      if (!set) failures.push({ id: "config-missing", message: `${platform} builds lack ${key}: rn2native config secrets` });
  const freeGb = freeDiskGb(ROOT);
  const minimum = config().min_free_disk_gb ?? 20;
  if (freeGb !== null && freeGb < minimum) failures.push({ id: "disk-low", message: `${freeGb} GB free, under ${minimum} GB: builds and simulators may fail` });
  return result("doctor", failures.length ? "INFRA" : "PASS", failures, { tools: report, injected, disk: { free_gb: freeGb, min_gb: minimum } });
};
