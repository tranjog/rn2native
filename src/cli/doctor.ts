// rn2native doctor: the tools rn2native needs, their versions and the versions required.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type AgentsConfig, adapterOf, loadAgents } from "./agent.ts";
import { AGENT_PROGRAMS } from "./harnesses.ts";
import { type Failure, type Result, result } from "./result.ts";
import { TOOL } from "../home.ts";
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
  /** Only a zero exit counts: mise prints its own version when it can't run a tool. */
  exitZero?: true;
};

/**
 * The project's mise.toml, or before `rn2native new` has written one, the skeleton's: the versions a
 * new project will pin.
 */
export const miseToml = (root = ROOT): string => {
  const project = join(root, "mise.toml");
  return readFileSync(existsSync(project) ? project : join(TOOL, "skeleton/common/mise.toml"), "utf8");
};

/** Versions pinned in mise.toml, e.g. { node: "24", ktlint: "1.8.0" }. */
export const misePins = (toml = miseToml()): Record<string, string> =>
  Object.fromEntries([...toml.matchAll(/^([\w-]+)\s*=\s*"([^"]+)"/gm)].map(([, name, version]) => [name, version]));

/** A tool mise manages, run at its pinned version: works with or without a project mise.toml, and never installs it (MISE_EXEC_AUTO_INSTALL in doctor). */
const viaMise = (name: string, pin: string | undefined, ...args: string[]): [string, ...string[]] => ["mise", "exec", pin ? `${name}@${pin}` : name, "--", name, ...args];

export const tools = (pins = misePins(), projectPinned = existsSync(join(ROOT, "mise.toml"))): Tool[] => [
  // Before `rn2native new` pins the project's Node, rn2native's own requirement (package.json engines).
  { name: "node", needed_for: "tooling", probe: ["node", "--version"], version: /v(\d+\.\d+\.\d+)/, required: projectPinned ? (pins.node ?? null) : "24+", hint: projectPinned ? "mise install" : "install Node 24 or later" },
  { name: "mise", needed_for: "tool pins", probe: ["mise", "--version"], version: /^(\d+\.\d+\.\d+)/, required: null, hint: "brew install mise" },
  { name: "git", needed_for: "worktrees, PRs", probe: ["git", "--version"], version: /(\d+\.\d+\.\d+)/, required: null, hint: "xcode-select --install" },
  { name: "gh", needed_for: "rn2native pr", probe: ["gh", "--version"], version: /(\d+\.\d+\.\d+)/, required: null, hint: "brew install gh, then gh auth login" },
  { name: "ktlint", needed_for: "rn2native lint", probe: viaMise("ktlint", pins.ktlint, "--version"), version: /(\d+\.\d+\.\d+)/, required: pins.ktlint ?? null, hint: `mise install ktlint@${pins.ktlint ?? "latest"}`, exitZero: true },
  { name: "swiftlint", needed_for: "rn2native lint", probe: viaMise("swiftlint", pins.swiftlint, "version"), version: /(\d+\.\d+\.\d+)/, required: pins.swiftlint ?? null, hint: `mise install swiftlint@${pins.swiftlint ?? "latest"}`, exitZero: true },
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
  cursor: "install the Cursor CLI (docs/agents.md) and sign in with `cursor-agent login`",
  opencode: "install opencode (docs/agents.md) and set up a provider with `opencode auth login`",
  grok: "install the Grok Build CLI (docs/agents.md) and sign in",
};

/** The agent CLIs the project's roles use (.rn2native/agents.json): each adapter's program. */
export const agentTools = (agents?: AgentsConfig): Tool[] => {
  let config: AgentsConfig;
  try {
    config = agents ?? loadAgents();
  } catch {
    return [];
  }
  const names = new Set(Object.values(config.roles).flatMap((role) => (role.transport ? [] : [adapterOf(config, role) ?? ""])).filter(Boolean));
  return [...names].map((name) => {
    const program = config.adapters?.[name]?.command[0] ?? AGENT_PROGRAMS[name] ?? name;
    return { name: program, needed_for: `agent roles on the ${name} adapter`, probe: [program, "--version"], version: /(\d+\.\d+(?:\.\d+)?)/, required: null, hint: AGENT_HINTS[name] ?? `install ${program} (agents.json "adapters".${name})` };
  });
};

/** A version satisfies a required prefix when it equals it or continues it with a dot; `24+` means major 24 or later. */
export const satisfies = (version: string, required: string | null) =>
  required === null ||
  (required.endsWith("+") ? Number(version.split(".")[0]) >= Number(required.slice(0, -1)) : version === required || version.startsWith(`${required}.`));

/** Free space on the volume holding `path`, in whole GB, or null when df can't tell. */
export const freeDiskGb = (path: string): number | null => {
  const df = run("df", ["-k", path], { timeoutMinutes: 1 });
  const kb = Number(df.stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  return df.status === 0 && Number.isFinite(kb) ? Math.floor(kb / 1024 / 1024) : null;
};

export const doctor = (list = tools()): Result => {
  const report = list.map((tool) => {
    const probe = run(tool.probe[0], tool.probe.slice(1), { timeoutMinutes: 1, env: { ...process.env, MISE_EXEC_AUTO_INSTALL: "false" } });
    const output = `${probe.stdout}\n${probe.stderr}`.trim();
    const version = probe.status === 0 || (output && !tool.exitZero) ? (output.match(tool.version)?.[1] ?? null) : null;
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
  // Before `rn2native sync-reference` there's no shared/ config, so nothing to inject yet.
  const synced = existsSync(join(ROOT, "shared/config/production.json"));
  const injected = synced ? { ios: injectedStatus("ios"), android: injectedStatus("android") } : { ios: {}, android: {} };
  for (const [platform, keys] of Object.entries(injected))
    for (const [key, set] of Object.entries(keys))
      if (!set) failures.push({ id: "config-missing", message: `${platform} builds lack ${key}: rn2native config secrets` });
  const freeGb = freeDiskGb(ROOT);
  // Before `rn2native init` there's no project config: the default minimum.
  const minimum = (existsSync(join(ROOT, ".rn2native/config.json")) ? config().min_free_disk_gb : undefined) ?? 20;
  if (freeGb !== null && freeGb < minimum) failures.push({ id: "disk-low", message: `${freeGb} GB free, under ${minimum} GB: builds and simulators may fail` });
  return result("doctor", failures.length ? "INFRA" : "PASS", failures, { tools: report, injected, disk: { free_gb: freeGb, min_gb: minimum } });
};
