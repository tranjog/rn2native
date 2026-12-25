// rn2native evidence prune [--older-than <days>] [--apply]
//
// Lists, and with --apply deletes, the main checkout's old stamped evidence: the agent, app, ci,
// device, render, drive and scaffold logs that each command writes under a `<stamp>-…` name. Kept:
// the RN references (evidence/rn-reference), run records (evidence/runs), anything git tracks (the
// committed summaries) and anything a committed summary or a run record in any worktree names.
// A feature worktree's own evidence goes with the worktree. Deleting needs the owner at a terminal.

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { HANDOFF_ENV } from "./handoff.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs, run } from "./util.ts";
import { mainRoot } from "./worktree.ts";

const USAGE = "rn2native evidence prune [--older-than <days>] [--apply]";
const DEFAULT_DAYS = 14;
const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/;
const KEPT = new Set(["rn-reference", "runs"]);

/** When a `<stamp>-…` name was written, or null for a name without one. */
export const stampedAt = (name: string): Date | null => {
  const m = STAMP.exec(name);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
};

const sizeOf = (path: string): number => {
  const stat = statSync(path);
  return stat.isDirectory() ? readdirSync(path).reduce((total, name) => total + sizeOf(join(path, name)), 0) : stat.size;
};

/** Text that may name an evidence path: committed summaries and every worktree's run records. */
const referencesIn = (root: string, tracked: string[]): string => {
  const texts = tracked.filter((path) => path.endsWith(".md")).map((path) => readFileSync(join(root, path), "utf8"));
  const roots = [root, ...(existsSync(join(root, ".worktrees")) ? readdirSync(join(root, ".worktrees")).map((name) => join(root, ".worktrees", name)) : [])];
  const records = (dir: string): string[] =>
    !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? records(join(dir, e.name)) : e.name.endsWith(".json") ? [readFileSync(join(dir, e.name), "utf8")] : []));
  return [...texts, ...roots.flatMap((r) => records(join(r, "evidence/runs")))].join("\n");
};

export type Candidate = { path: string; bytes: number };

/** Stamped evidence under `root` older than `cutoff` that nothing keeps (pure but for the file system). */
export const pruneCandidates = (root: string, cutoff: Date, tracked: string[], references: string): Candidate[] => {
  const holdsTracked = (rel: string) => tracked.some((path) => path === rel || path.startsWith(`${rel}/`));
  const found: Candidate[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      if (dir === join(root, "evidence") && KEPT.has(entry.name)) continue;
      const at = stampedAt(entry.name);
      if (at) {
        if (at < cutoff && !holdsTracked(rel) && !references.includes(rel) && !references.includes(path)) found.push({ path: rel, bytes: sizeOf(path) });
      } else if (entry.isDirectory()) walk(path);
    }
  };
  if (existsSync(join(root, "evidence"))) walk(join(root, "evidence"));
  return found.sort((a, b) => a.path.localeCompare(b.path));
};

const ownerAtTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env[HANDOFF_ENV];

export const prune = (args: string[], tty = ownerAtTTY(), now = new Date()): Result => {
  const { options, flags, positional } = parseArgs(args, ["older-than"], ["apply"]);
  const days = options["older-than"] === undefined ? DEFAULT_DAYS : Number(options["older-than"]);
  if (positional.length || !Number.isInteger(days) || days < 1) throw new UsageError(USAGE);
  const apply = flags.has("apply");
  if (apply && !tty) throw new Stop("BLOCKED", { id: "owner-only", message: "rn2native evidence prune --apply deletes evidence: the owner runs it at a terminal" });
  const root = mainRoot();
  const tracked = run("git", ["ls-files", "evidence"], { cwd: root, timeoutMinutes: 1 }).stdout.split("\n").filter(Boolean);
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const candidates = pruneCandidates(root, cutoff, tracked, referencesIn(root, tracked));
  if (apply) for (const c of candidates) rmSync(join(root, c.path), { recursive: true, force: true });
  const bytes = candidates.reduce((total, c) => total + c.bytes, 0);
  return result("evidence prune", "PASS", [], { applied: apply, older_than_days: days, removed: apply ? candidates.length : 0, candidates: candidates.map((c) => c.path), megabytes: Math.round(bytes / 1e5) / 10 });
};
