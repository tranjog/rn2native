// The Mac rn2native runs on: whether its screen is locked, waiting until it's usable again, and freeing disk:
// when it runs low (freeDisk) and before each feature's run (cleanBeforeFeature).
//
// The owner lets the Mac sleep or unplugs the network now and then (2026-12-05), so `rn2native run` retries
// a step the machine failed only while the screen is unlocked, and on unlock: a locked screen (and a
// sleeping Mac, which wakes locked) pauses the run instead of using up its retries. A Mac that stays
// awake behind the lock screen (rn2native run's `caffeinate` keeps it up, and its simulators and emulator run
// there) goes on after AWAKE_LOCKED_MINUTES: a night away from the keyboard doesn't hold the run.
// Nothing here keeps the Mac awake.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { withLock } from "./ci.ts";
import { sweepScratchTmp } from "./maestro.ts";
import { Stop } from "./result.ts";
import { branchFor, mainRoot } from "./worktree.ts";
import { ROOT, config, run } from "./util.ts";

type ConsoleSession = { kCGSSessionUserIDKey?: number; kCGSSessionOnConsoleKey?: boolean; CGSSessionScreenIsLocked?: boolean };

/**
 * Whether this user's console session is locked, from `ioreg`'s IOConsoleUsers (JSON via plutil): the
 * session holds `CGSSessionScreenIsLocked` while the lock screen shows, and isn't on the console at the
 * login window (another user switched in). Another user's session doesn't count.
 */
export const sessionLocked = (ioregJson: string, uid: number): boolean => {
  let root: unknown;
  try {
    root = JSON.parse(ioregJson);
  } catch {
    return false;
  }
  const node = (Array.isArray(root) ? root[0] : root) as { IOConsoleUsers?: ConsoleSession[] } | undefined;
  const mine = (node?.IOConsoleUsers ?? []).find((s) => s.kCGSSessionUserIDKey === uid);
  if (!mine) return false;
  return mine.CGSSessionScreenIsLocked === true || mine.kCGSSessionOnConsoleKey === false;
};

/** Whether the screen is locked now; false off macOS, or when ioreg can't say. */
export const screenLocked = (): boolean => {
  if (process.platform !== "darwin" || typeof process.getuid !== "function") return false;
  const tree = spawnSync("sh", ["-c", "ioreg -n Root -d1 -a | plutil -convert json -o - -"], { encoding: "utf8", timeout: 30_000 });
  return tree.status === 0 && sessionLocked(tree.stdout, process.getuid());
};

const POLL_SECONDS = 30;
const pause = () => spawnSync("sleep", [String(POLL_SECONDS)]);
/** Locked but awake this long, every poll on time: the Mac can run the step, so stop waiting for the unlock. */
const AWAKE_LOCKED_MINUTES = 10;

type ReadyDeps = { locked: () => boolean; reachable: (host: string) => boolean; pause: () => void; now?: () => number };

/**
 * Waits until the screen is unlocked, or the Mac has stayed awake behind the lock screen for
 * AWAKE_LOCKED_MINUTES, and `host` answers. Only unlocked time counts toward `unlockedMinutes`: a
 * sleeping Mac waits for the owner however long it takes (up to `lockedHours`), so a night asleep
 * costs no retries. A poll that overran its pause means the Mac slept, and the awake count starts
 * again. Whether the Mac got there.
 */
export const waitUntilReady = (host: string, unlockedMinutes = 120, lockedHours = 72, deps: ReadyDeps = { locked: screenLocked, reachable: (h: string) => reachable(h), pause }): boolean => {
  const now = deps.now ?? Date.now;
  let unlocked = 0;
  let awakeLocked = 0;
  const lockedUntil = now() + lockedHours * 3_600_000;
  while (now() < lockedUntil) {
    if (awakeLocked < AWAKE_LOCKED_MINUTES * 60 && deps.locked()) {
      const before = now();
      deps.pause();
      awakeLocked = now() - before < 2 * POLL_SECONDS * 1000 ? awakeLocked + POLL_SECONDS : 0;
      continue;
    }
    if (deps.reachable(host)) return true;
    if (unlocked >= unlockedMinutes * 60) return false;
    deps.pause();
    unlocked += POLL_SECONDS;
  }
  return false;
};

const reachable = (host: string) => run("curl", ["-sS", "-o", "/dev/null", "-m", "15", "-I", host], { timeoutMinutes: 1 }).status === 0;

/** Free space on the volume holding the checkout, in GB; null when df can't say. */
export const freeGb = (path = ROOT): number | null => {
  const df = run("df", ["-k", path], { timeoutMinutes: 1 });
  const kb = Number(df.stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  return df.status === 0 && Number.isFinite(kb) ? kb / 1024 / 1024 : null;
};

/** Below this many GB free (.rn2native/config.json's min_free_disk_gb, which rn2native doctor checks too), a retry first removes what rn2native's runs leave behind. */
const lowDiskGb = () => config().min_free_disk_gb ?? 20;

/** Removes the entries of `dir` matching `match` that nothing has changed for `maxAgeMs`. */
const pruneOld = (dir: string, match: (name: string) => boolean, maxAgeMs: number, now = Date.now()): number => {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!match(name)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs < maxAgeMs) continue;
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return removed;
};

/**
 * Frees disk when it runs low, from what rn2native's runs leave behind: Maestro's debug output older than two
 * days (~/.maestro/tests; rn2native keeps what it needs in evidence/, and the output records the test
 * account), RN's bin scripts' `mm-pull-*` older than an hour, and idle scratch directories
 * (sweepScratchTmp). What it removed, and the GB free after.
 */
export const freeDisk = (base = { maestro: join(homedir(), ".maestro", "tests"), tmp: tmpdir() }): { removed: number; free: number | null } => {
  const before = freeGb();
  if (before !== null && before >= lowDiskGb()) return { removed: 0, free: before };
  let removed = pruneOld(base.maestro, () => true, 2 * 24 * 3_600_000);
  removed += pruneOld(base.tmp, (name) => name.startsWith("mm-pull-"), 3_600_000);
  sweepScratchTmp(base.tmp);
  return { removed, free: freeGb() };
};

/** Maestro debug output this recent may belong to a Maestro still running, so the pre-feature cleanup leaves it. */
const MAESTRO_IN_USE_MS = 10 * 60_000;

export type CleanupDeps = {
  /** Maestro's debug output (~/.maestro/tests). */
  maestro: string;
  /** rn2native ci's detached worktree (.worktrees/ci, ci.ts), or null when there is none. */
  ciWorktree: string | null;
  /** The commit the CI worktree is at, or null when unreadable. */
  ciHead: () => string | null;
  /** Whether `commit` is in `ref`'s history (`git merge-base --is-ancestor`); false when `ref` doesn't exist. */
  inHistory: (commit: string, ref: string) => boolean;
  /** Removes the CI worktree under rn2native ci's lock; false, leaving it, while an rn2native ci holds the lock. */
  removeCi: () => boolean;
  now?: () => number;
};

/**
 * Whether rn2native ci's worktree holds a build of `feature`'s branch: its HEAD is one of the branch's own
 * commits (on the branch, not on main). Only then does its incremental build output help this run;
 * after another feature, its build is of a tree this branch has moved past.
 */
export const ciUsefulFor = (feature: string, head: string | null, inHistory: CleanupDeps["inHistory"]): boolean =>
  head !== null && inHistory(head, branchFor(feature)) && !inHistory(head, "origin/main");

/**
 * Before each feature's run (rn2native run, not its lanes): removes Maestro's debug output (rn2native keeps what it
 * needs in evidence/, and the output records the test account) but what a running Maestro may still
 * be writing, and rn2native ci's worktree unless it holds a build of this feature's branch (ciUsefulFor) or
 * an rn2native ci is using it.
 */
export const cleanBeforeFeature = (feature: string, deps: CleanupDeps = liveCleanupDeps()): { maestro: number; ci: "removed" | "kept" | "busy" | "absent" } => {
  const maestro = pruneOld(deps.maestro, () => true, MAESTRO_IN_USE_MS, deps.now?.() ?? Date.now());
  if (!deps.ciWorktree) return { maestro, ci: "absent" };
  if (ciUsefulFor(feature, deps.ciHead(), deps.inHistory)) return { maestro, ci: "kept" };
  return { maestro, ci: deps.removeCi() ? "removed" : "busy" };
};

const liveCleanupDeps = (): CleanupDeps => {
  const main = mainRoot(ROOT);
  const ci = join(main, ".worktrees", "ci");
  const git = (...args: string[]) => spawnSync("git", ["-C", main, ...args], { encoding: "utf8" });
  return {
    maestro: join(homedir(), ".maestro", "tests"),
    ciWorktree: existsSync(ci) ? ci : null,
    ciHead: () => {
      const head = spawnSync("git", ["-C", ci, "rev-parse", "HEAD"], { encoding: "utf8" });
      return head.status === 0 ? head.stdout.trim() : null;
    },
    inHistory: (commit, ref) => git("merge-base", "--is-ancestor", commit, ref).status === 0,
    removeCi: () => {
      try {
        withLock(main, () => {
          // A checked-out submodule's read-only files stop both `git worktree remove` and rmSync.
          spawnSync("chmod", ["-R", "u+w", ci]);
          if (git("worktree", "remove", "--force", "--force", ci).status !== 0) rmSync(ci, { recursive: true, force: true });
          git("worktree", "prune");
        });
        return true;
      } catch (error) {
        if (error instanceof Stop && error.failure.id === "ci-busy") return false;
        throw error;
      }
    },
  };
};
