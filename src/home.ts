// The two roots rn2native works between.
//
// TOOL is where rn2native is installed: its code, templates, skills, docs and defaults.
// ROOT is the native project being worked on: the git checkout (or linked worktree) that holds the
// current directory. Every command, and every child a command starts, finds the project by its cwd,
// so a child started in a feature worktree works on that worktree.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const TOOL = resolve(import.meta.dirname, "..");

/**
 * A script of rn2native's to run with node, by its path in the repository (`src/cli/watchdog.ts`): the
 * compiled .js beside it when there is one, as in the npm package (scripts/compile.ts), else the .ts.
 */
export const script = (path: string): string => {
  const js = join(TOOL, path.replace(/\.ts$/, ".js"));
  return existsSync(js) ? js : join(TOOL, path);
};

/** The project's rn2native configuration directory. */
export const CONFIG_DIR = ".rn2native";

/** Git as the cwd chooses it: without the repository variables a git hook exports. */
const git = (args: string[], cwd?: string) =>
  spawnSync("git", args, { cwd, encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))) });

/**
 * The project holding `cwd`: the nearest directory with a `.rn2native/` from `cwd` up to the git top
 * level, else the git top level, else `cwd` itself outside a repository. The search stops at the top
 * level, so a feature worktree is its own project even before it has the configuration.
 */
export const projectRoot = (cwd = process.cwd()): string => {
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  const limit = top.status === 0 ? realpathSync(top.stdout.trim()) : null;
  for (let dir = realpathSync(resolve(cwd)); limit && dir.startsWith(limit); dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_DIR))) return dir;
    if (dir === limit) break;
  }
  return limit ?? resolve(cwd);
};

export const ROOT = projectRoot();

/**
 * A project configuration file: `<project>/.rn2native/<name>`, else rn2native's default for it
 * (`defaults/<name>`) when there is one. The project's path when neither exists, so a read fails
 * naming the file the project should add.
 */
export const configFile = (name: string, root = ROOT): string => {
  const own = join(root, CONFIG_DIR, name);
  if (existsSync(own)) return own;
  const fallback = join(TOOL, "defaults", name);
  return existsSync(fallback) ? fallback : own;
};

/**
 * The rn2native that runs the gates: the tree of its checkout's HEAD, else its package version. Gate
 * results are reused only while this is unchanged.
 */
export const toolVersion = (): string => {
  const tree = git(["rev-parse", "HEAD^{tree}"], TOOL);
  if (tree.status === 0) return tree.stdout.trim();
  return `package-${JSON.parse(readFileSync(join(TOOL, "package.json"), "utf8")).version ?? "unknown"}`;
};

/** PATH with rn2native's bin/ first, so the agents and scripts a command starts can run `rn2native`. */
export const pathWithTool = (path = process.env.PATH ?? ""): string => [join(TOOL, "bin"), ...path.split(":").filter((dir) => dir && dir !== join(TOOL, "bin"))].join(":");

/** rn2native's own executables: `rn2native` itself, or one of its helpers in libexec/. */
export const tool = (name: "rn2native" | "gen" | "lint" | "scaffold" | "manifest" | "parity-run" | "sync-reference" | "user-token"): string =>
  name === "rn2native" ? join(TOOL, "bin/rn2native") : join(TOOL, "libexec", name);
