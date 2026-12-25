// A lock on the feature checkout's git index, across processes: `rn2native run --parallel` runs an iOS and an
// Android lane in one worktree, and staging then committing is two git commands another lane could
// interleave with (its staged files landing in this commit, or `index.lock` refusing one of them).

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { Stop } from "./result.ts";
import { run } from "./util.ts";

const WAIT_MS = 5 * 60 * 1000;
/** A holder that's gone, or held it this long, left it behind (a crash between its git commands). */
const STALE_MS = 10 * 60 * 1000;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The lock directory: in the repository's common git dir, so every worktree of it shares one. */
export const lockDir = (root: string): string => {
  const common = run("git", ["rev-parse", "--git-common-dir"], { cwd: root, timeoutMinutes: 1 }).stdout.trim() || ".git";
  return join(isAbsolute(common) ? common : join(root, common), "rn2native-index.lock.d");
};

/** The lock directories this process holds: a nested call (a protected file's write around the
 * commit that takes it again) runs at once rather than waiting on itself. */
const held = new Set<string>();

/**
 * Runs `body` holding the repository's rn2native index lock (mkdir is atomic); waits up to five minutes for
 * it. Besides staging and committing, a protected file's write and its commit run under it, and the
 * integrity gate reads the checkout under it, so the other lane never sees the file written but not
 * yet committed. Re-entrant within one process.
 */
export const withRepoLock = <T>(root: string, body: () => T, dir = lockDir(root)): T => {
  if (held.has(dir)) return body();
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder = 0;
      let since = Date.now();
      try {
        holder = Number(readFileSync(join(dir, "pid"), "utf8"));
        since = statSync(dir).mtimeMs;
      } catch {
        // Being made or removed right now: look again.
      }
      if ((holder && !alive(holder)) || Date.now() - since > STALE_MS) rmSync(dir, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new Stop("INFRA", { id: "repo-locked", message: `another rn2native process (pid ${holder || "?"}) has held ${dir} for over five minutes` });
      else pause(250);
    }
  }
  held.add(dir);
  try {
    writeFileSync(join(dir, "pid"), String(process.pid));
    return body();
  } finally {
    held.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  }
};
