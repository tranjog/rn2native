// One worktree per feature: <main>/.worktrees/<feature> on branch feature/<feature>, shared by
// both platforms (tooling-contract.md §8). reference/rn is a read-only `git archive` export of the
// pinned commit without .rn2native/agent-excludes (§7), made again whenever the pin has moved.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { featureName, loadManifest } from "./manifest.ts";
import { Stop } from "./result.ts";
import { ROOT, run } from "./util.ts";
import { configFile } from "../home.ts";

const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, timeoutMinutes: 5 });

/** The main checkout, even when rn2native runs inside a worktree. */
export const mainRoot = (root = ROOT) => {
  const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
  return common ? dirname(common) : root;
};

export const branchFor = (feature: string) => `feature/${feature}`;
export const worktreePath = (feature: string, root = ROOT) => join(mainRoot(root), ".worktrees", feature);

/** `featureName` against the main checkout's manifest; a name with its area is returned as given. */
export const resolveFeature = (name: string, root = ROOT): string => (name.includes(".") ? name : featureName(loadManifest(mainRoot(root)), name));

/** Where a feature's work lives: this checkout when it's on the feature branch, else its worktree. */
export const featureRoot = (feature: string, root = ROOT): string => {
  if (git(root, "branch", "--show-current").stdout.trim() === branchFor(feature)) {
    // Run inside the feature's worktree (as agents run it): link the shared files here too.
    const main = mainRoot(root);
    if (main !== root) {
      linkShared(main, root);
      refreshReference(main, root);
    }
    return root;
  }
  const path = worktreePath(feature, root);
  if (!existsSync(path)) throw new Stop("BLOCKED", { id: "worktree-missing", message: `no worktree for ${feature}: run rn2native plan start ${feature}` });
  // Worktrees made before a shared file was added get its link on their next command.
  linkShared(mainRoot(root), path);
  refreshReference(mainRoot(root), path);
  return path;
};

/** Creates the feature's worktree from main if it doesn't exist yet. Returns its path and whether it was created. */
export const ensureWorktree = (feature: string, root = ROOT): { path: string; created: boolean } => {
  const main = mainRoot(root);
  const path = worktreePath(feature, root);
  if (existsSync(path)) {
    linkShared(main, path);
    refreshReference(main, path);
    return { path, created: false };
  }
  const branch = branchFor(feature);
  const exists = git(main, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).status === 0;
  const add = exists ? git(main, "worktree", "add", path, branch) : git(main, "worktree", "add", "-b", branch, path, "main");
  if (add.status !== 0) throw new Stop("INFRA", { id: "worktree-failed", message: add.stderr.trim() || "git worktree add failed" });
  exportReference(main, path);
  linkShared(main, path);
  return { path, created: true };
};

/**
 * Git-ignored files a worktree shares with the main checkout, as links: the tooling's dependencies
 * and the injected build values, without which a worktree's app builds lack the payments SDK and signed-out
 * requests (#40). The secrets link is made even before `rn2native config secrets` writes the file.
 */
export const SHARED = ["ios/Config/Secrets.xcconfig"];

export const linkShared = (main: string, worktree: string) => {
  for (const path of SHARED) {
    const source = join(main, path);
    const target = join(worktree, path);
    const linked = (() => {
      try {
        lstatSync(target);
        return true;
      } catch {
        return false;
      }
    })();
    if (linked) continue;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target);
  }
};

/** What agents never receive from any reference: env files and signing keys, at any depth (tar patterns). */
export const DEFAULT_AGENT_EXCLUDES = [".env", ".env.*", "*.keystore", "*.jks", "*.p12", "*.p8", "*.mobileprovision"];

/** `.rn2native/agent-excludes` as `rn2native init` writes it; `extra` are the app's own files, under reference/rn. */
export const agentExcludesFile = (extra: string[] = []) =>
  [
    "# Paths in reference/rn that agent worktrees never receive (tar patterns, one per line; a bare name",
    "# matches at any depth). Add every file that holds a real secret or password: agents must never read",
    "# or send them.",
    ...DEFAULT_AGENT_EXCLUDES,
    ...extra,
    "",
  ].join("\n");

/** Paths the reference export leaves out: `.rn2native/agent-excludes`, else the defaults. */
export const agentExcludes = (root = ROOT) =>
  (existsSync(configFile("agent-excludes", root)) ? readFileSync(configFile("agent-excludes", root), "utf8") : agentExcludesFile())
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

/** The export's record of the commit it was made from. Git ignores it: reference/rn is a submodule path. */
export const EXPORT_MARK = ".rn2native-export";

const pinnedReference = (main: string) => {
  const pinned = git(main, "ls-tree", "HEAD", "reference/rn").stdout.split(/\s+/)[2];
  if (!pinned) throw new Stop("INFRA", { id: "reference-missing", message: "reference/rn isn't a pinned submodule" });
  return pinned;
};

/**
 * Exports the reference again when the main checkout's pin has moved since the worktree's export was
 * made (or the export predates the mark), so captures and agents never run an old reference's scripts.
 */
export const refreshReference = (main: string, worktree: string) => {
  // A checkout without the pinned submodule (tests' scratch repositories) has nothing to export.
  if (!git(main, "ls-tree", "HEAD", "reference/rn").stdout.trim()) return false;
  const target = join(worktree, "reference/rn");
  const mark = join(target, EXPORT_MARK);
  const pinned = pinnedReference(main);
  if (existsSync(mark) && readFileSync(mark, "utf8").trim() === pinned) return false;
  if (existsSync(target)) {
    makeWritable(target);
    rmSync(target, { recursive: true, force: true });
  }
  exportReference(main, worktree);
  return true;
};

const exportReference = (main: string, worktree: string) => {
  const pinned = pinnedReference(main);
  const target = join(worktree, "reference/rn");
  mkdirSync(target, { recursive: true });
  const excludes = agentExcludes(main).flatMap((path) => ["--exclude", path]);
  const archive = run("bash", ["-c", `git -C reference/rn archive --format=tar "$1" | tar -x -C "$2" ${excludes.map((e) => `'${e}'`).join(" ")}`, "export", pinned, target], {
    cwd: main,
    timeoutMinutes: 10,
  });
  if (archive.status !== 0) throw new Stop("INFRA", { id: "reference-export-failed", message: archive.stderr.trim() || "git archive failed" });
  writeFileSync(join(target, EXPORT_MARK), `${pinned}\n`);
  makeReadOnly(target);
};

export const makeWritable = (path: string) => {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  chmodSync(path, stat.mode | 0o200);
  if (stat.isDirectory()) for (const entry of readdirSync(path)) makeWritable(join(path, entry));
};

const makeReadOnly = (path: string) => {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) for (const entry of readdirSync(path)) makeReadOnly(join(path, entry));
  // Scripts in the checkout keep their execute bits.
  chmodSync(path, stat.isDirectory() ? 0o555 : stat.mode & 0o555);
};

export const relativeTo = (root: string, path: string) => resolve(root, path);
