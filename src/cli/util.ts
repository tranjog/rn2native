import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { UsageError } from "./result.ts";

import { ROOT, configFile, pathWithTool, script } from "../home.ts";

export { ROOT };

export type Config = { no_progress_cycles: number; pr_wip_limit: number; agent_timeout_minutes: number; agent_stall_minutes?: number; build_timeout_minutes: number; test_timeout_minutes?: number; min_free_disk_gb?: number; rn_checkout?: string; rn_ios_scheme?: string; rn_build_env?: Record<string, string>;
  /** Where `rn2native run` captures RN references itself: a simulator UDID and an emulator AVD. */
  rn_reference_devices?: Partial<Record<"ios" | "android", string>>;
};
/** The run limits a project needn't set (docs/configuration.md, Agents and gates). */
export const CONFIG_DEFAULTS = { no_progress_cycles: 2, pr_wip_limit: 2, agent_timeout_minutes: 90, agent_stall_minutes: 45, build_timeout_minutes: 30, test_timeout_minutes: 10, min_free_disk_gb: 20 } as const;

export const config = (): Config => ({ ...CONFIG_DEFAULTS, ...JSON.parse(readFileSync(configFile("config.json"), "utf8")) });

/** `--name value` options and positionals. Flags listed in `booleans` take no value. */
export const parseArgs = (args: string[], allowed: string[], booleans: string[] = []) => {
  const options: Record<string, string> = {};
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (booleans.includes(name)) flags.add(name);
    else if (allowed.includes(name)) {
      if (i + 1 >= args.length) throw new UsageError(`--${name} needs a value`);
      options[name] = args[++i];
    } else throw new UsageError(`unknown option --${name}`);
  }
  return { options, flags, positional };
};

export const platformArg = (value: string | undefined, both = false): Array<"ios" | "android"> => {
  if (value === "ios" || value === "android") return [value];
  if (both && value === "both") return ["ios", "android"];
  throw new UsageError(`--platform must be ios${both ? ", android or both" : " or android"}`);
};

export type Run = { status: number | null; stdout: string; stderr: string; timedOut: boolean; stalled?: boolean; missing: boolean; ms: number };

/**
 * Git's repository variables. A git hook exports them (in a linked worktree GIT_DIR is absolute), and
 * any git a child runs would then act on that repository whatever its cwd. rn2native always chooses the
 * repository by cwd, so children never inherit them.
 */
const REPO_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];
export const withoutRepoVars = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([key]) => !REPO_VARS.includes(key)));

const WATCHDOG = script("src/cli/watchdog.ts");
const WATCHDOG_TIMED_OUT = 124;
const WATCHDOG_STALLED = 125;
const WATCHDOG_NOT_FOUND = 127;
/** How long past a wall-clock deadline spawnSync's own (monotonic) timeout still waits for the watchdog. */
const WATCHDOG_BACKSTOP_MS = 2 * 60 * 1000;

/**
 * Runs a command with a bounded wait (contract: all waits are bounded). spawnSync's timeout counts
 * only time the Mac is awake; `wallClock` bounds the wait by the clock on the wall instead, through
 * watchdog.ts, which also keeps the Mac from idle sleep while the command runs (agent workers).
 */
export const run = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMinutes?: number;
    input?: string;
    gitIndex?: string;
    wallClock?: boolean;
    /** With `wallClock`: stop the command once nothing in `watch` has changed for `minutes` (watchdog.ts). */
    idle?: { watch: string; minutes: number };
  } = {},
): Run => {
  const started = Date.now();
  const timeout = (options.timeoutMinutes ?? config().build_timeout_minutes) * 60 * 1000;
  // `gitIndex` is the one repository variable rn2native sets itself: a scratch index for snapshots.
  const base = withoutRepoVars(options.env ?? process.env);
  const env = { ...base, PATH: pathWithTool(base.PATH) };
  const [file, argv] = options.wallClock
    ? [
        process.execPath,
        [
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
          WATCHDOG,
          String(started + timeout),
          ...(options.idle ? ["--idle-ms", String(Math.round(options.idle.minutes * 60 * 1000)), "--watch", options.idle.watch] : []),
          command,
          ...args,
        ],
      ]
    : [command, args];
  const result = spawnSync(file, argv, {
    cwd: options.cwd ?? ROOT,
    env: options.gitIndex ? { ...env, GIT_INDEX_FILE: options.gitIndex } : env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: 256 * 1024 * 1024,
    // With the watchdog, a backstop: SIGTERM lets it stop the command's tree on its way out.
    timeout: options.wallClock ? timeout + WATCHDOG_BACKSTOP_MS : timeout,
    killSignal: options.wallClock ? "SIGTERM" : "SIGKILL",
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const watched = options.wallClock && !error;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: error?.code === "ETIMEDOUT" || (watched === true && result.status === WATCHDOG_TIMED_OUT),
    stalled: watched === true && result.status === WATCHDOG_STALLED,
    missing: error?.code === "ENOENT" || (watched === true && result.status === WATCHDOG_NOT_FOUND),
    ms: Date.now() - started,
  };
};

/** A UTC timestamp for run ids and evidence directories: 20261114T101500Z. */
/**
 * Where the branch left main: the merge base with `origin/main`, or with `main` when there's no
 * remote (scratch repositories). The local `main` lags `origin/main` until someone fast-forwards it,
 * and diffing against it would count merged PRs' files as the branch's own.
 */
export const branchBase = (root: string): string => {
  const base = (ref: string) => run("git", ["merge-base", "HEAD", ref], { cwd: root, timeoutMinutes: 2 }).stdout.trim();
  return base("origin/main") || base("main");
};

export const stamp = (date = new Date()) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export const writeArtifact = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

// --- no_progress (tooling-contract.md §2) ----------------------------------------------------
// true after `no_progress_cycles` consecutive repair cycles without a lower failures_total.

const PROGRESS_DIR = join(ROOT, "evidence/.rn2native/progress");

export const noProgress = (history: number[], cycles: number): boolean => {
  if (history.length <= cycles) return false;
  const best = Math.min(...history.slice(0, -cycles));
  return history.slice(-cycles).every((total) => total >= best) && history[history.length - 1] > 0;
};

/** One cycle in a scope's progress record: its failure count, and the ids of its failures. */
type Cycle = number | { total: number; ids: string[] };

/**
 * Whether the latest cycle failed for a reason no earlier cycle did: the work got further (past
 * lint to the review, say), which is progress even when the count didn't fall.
 */
export const newFailure = (history: Cycle[]): boolean => {
  const last = history.at(-1);
  if (!last || typeof last === "number") return false;
  const seen = new Set(history.slice(0, -1).flatMap((cycle) => (typeof cycle === "number" ? [] : cycle.ids)));
  return last.ids.some((id) => !seen.has(id));
};

/**
 * Appends this cycle's failures_total for `key` (a scope), with its failure ids, and says whether
 * progress has stalled: the count hasn't fallen for `no_progress_cycles` cycles, and the latest
 * cycle failed for nothing new. PASS resets it.
 */
export const recordProgress = (key: string, failuresTotal: number, passed: boolean, ids: string[] = []): boolean => {
  const path = join(PROGRESS_DIR, `${key.replace(/[^\w.-]+/g, "_")}.json`);
  if (passed) {
    writeArtifact(path, "[]");
    return false;
  }
  const history: Cycle[] = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  history.push({ total: failuresTotal, ids: [...new Set(ids)] });
  writeArtifact(path, JSON.stringify(history));
  if (newFailure(history)) return false;
  return noProgress(
    history.map((cycle) => (typeof cycle === "number" ? cycle : cycle.total)),
    config().no_progress_cycles,
  );
};
