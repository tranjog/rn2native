// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { test } from "node:test";

import { ciUsefulFor, cleanBeforeFeature, sessionLocked, waitUntilReady } from "./host.ts";

const ioreg = (sessions: object[]) => JSON.stringify([{ IOConsoleUsers: sessions }]);

test("the screen is locked when this user's console session says so, not another user's", () => {
  assert.equal(sessionLocked(ioreg([{ kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: true }]), 501), false);
  assert.equal(sessionLocked(ioreg([{ kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: true }]), 501), true);
  // The login window (another user switched in): this session isn't on the console.
  assert.equal(sessionLocked(ioreg([{ kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: false }]), 501), true);
  // Another user's locked session doesn't lock this one.
  assert.equal(
    sessionLocked(ioreg([{ kCGSSessionUserIDKey: 502, CGSSessionScreenIsLocked: true }, { kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: true }]), 501),
    false,
  );
  assert.equal(sessionLocked("not json", 501), false);
});

test("waiting for the Mac: a sleeping Mac waits without using the unlocked budget", () => {
  // Locked and asleep for many polls (each pause overruns: the Mac slept through it), then unlocked
  // with the network back: ready.
  let polls = 0;
  let clock = 0;
  const asleepThenBack = { locked: () => polls < 500, reachable: () => polls >= 500, pause: () => void (polls++, (clock += 3_600_000)), now: () => clock };
  assert.equal(waitUntilReady("h", 1, 1000, asleepThenBack), true);
  assert.equal(polls, 500);
  // Unlocked with no network: gives up once the unlocked budget (1 minute = 2 polls) is spent.
  let tries = 0;
  const offline = { locked: () => false, reachable: () => (tries++, false), pause: () => {} };
  assert.equal(waitUntilReady("h", 1, 72, offline), false);
  assert.equal(tries, 3);
});

test("waiting for the Mac: awake behind the lock screen for ten minutes, it goes on", () => {
  // Every pause takes its 30 seconds: the Mac is awake (rn2native run's caffeinate), only locked.
  let polls = 0;
  let clock = 0;
  const awakeLocked = { locked: () => true, reachable: () => true, pause: () => void (polls++, (clock += 30_000)), now: () => clock };
  assert.equal(waitUntilReady("h", 1, 72, awakeLocked), true);
  assert.equal(polls, 20);
  // A sleep in between starts the awake count again.
  polls = 0;
  clock = 0;
  const sleptOnce = { ...awakeLocked, pause: () => void (polls++, (clock += polls === 10 ? 3_600_000 : 30_000)) };
  assert.equal(waitUntilReady("h", 1, 72, sleptOnce), true);
  assert.equal(polls, 30);
});

test("cleanup before a feature: Maestro output goes but what a running Maestro may be writing", async () => {
  const { mkdtempSync, mkdirSync, utimesSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const maestro = mkdtempSync(join(tmpdir(), "rn2native-cleanup-"));
  const now = Date.now();
  for (const [name, ageMinutes] of [["old", 60 * 24], ["hour", 60], ["fresh", 2]] as const) {
    const dir = join(maestro, name);
    mkdirSync(dir);
    const at = (now - ageMinutes * 60_000) / 1000;
    utimesSync(dir, at, at);
  }
  const out = cleanBeforeFeature("profile.guide", { maestro, ciWorktree: null, ciHead: () => null, inHistory: () => false, removeCi: () => assert.fail("no CI worktree to remove"), now: () => now });
  assert.deepEqual(out, { maestro: 2, ci: "absent" });
  assert.deepEqual(readdirSync(maestro), ["fresh"]);
});

test("cleanup before a feature: the CI worktree stays only while it holds a build of this feature's branch", () => {
  const history: Record<string, string[]> = { "feature/profile.guide": ["main1", "guide1"], "origin/main": ["main1"] };
  const inHistory = (commit: string, ref: string) => (history[ref] ?? []).includes(commit);
  const clean = (head: string | null) => {
    let removed = false;
    const out = cleanBeforeFeature("profile.guide", { maestro: "/nonexistent", ciWorktree: "/ci", ciHead: () => head, inHistory, removeCi: () => (removed = true) });
    return { ci: out.ci, removed };
  };
  // Built from this feature's own commit (a resumed run): kept.
  assert.deepEqual(clean("guide1"), { ci: "kept", removed: false });
  // Built from main or another feature's branch: removed.
  assert.deepEqual(clean("main1"), { ci: "removed", removed: true });
  assert.deepEqual(clean("intro1"), { ci: "removed", removed: true });
  // Unreadable HEAD: removed.
  assert.deepEqual(clean(null), { ci: "removed", removed: true });
  assert.equal(ciUsefulFor("profile.photo-add", "guide1", inHistory), false);
});

test("cleanup before a feature: the CI worktree stays while an rn2native ci is using it", () => {
  const out = cleanBeforeFeature("profile.guide", { maestro: "/nonexistent", ciWorktree: "/ci", ciHead: () => "intro1", inHistory: () => false, removeCi: () => false });
  assert.equal(out.ci, "busy");
});
