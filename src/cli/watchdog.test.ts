import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "./util.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a wall-clock run stops the command and what it started at the deadline", () => {
  // The shell prints its background child's pid, then waits on it: both outlive the deadline.
  const outcome = run("sh", ["-c", "sleep 60 & echo $!; wait"], { timeoutMinutes: 0.02, wallClock: true });
  assert.equal(outcome.timedOut, true);
  assert.ok(outcome.ms < 20_000, `stopped in ${outcome.ms} ms`);
  const grandchild = Number(outcome.stdout.trim());
  assert.ok(grandchild > 0 && !alive(grandchild), "the background sleep went with the shell");
});

test("a wall-clock run passes the command's output and exit code through", () => {
  const outcome = run("sh", ["-c", "echo out; echo err >&2; exit 3"], { timeoutMinutes: 1, wallClock: true });
  assert.deepEqual([outcome.status, outcome.stdout, outcome.stderr, outcome.timedOut, outcome.missing], [3, "out\n", "err\n", false, false]);
  const missing = run("rn2native-no-such-command", [], { timeoutMinutes: 1, wallClock: true });
  assert.deepEqual([missing.missing, missing.timedOut], [true, false]);
});

test("a watched run stops once nothing in its folder changes for the idle time, and not while it does", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-watchdog-"));
  try {
    const idle = run("sh", ["-c", "sleep 60"], { timeoutMinutes: 1, wallClock: true, idle: { watch: dir, minutes: 0.05 } });
    assert.deepEqual([idle.stalled, idle.timedOut], [true, false]);
    assert.ok(idle.ms < 20_000, `stopped in ${idle.ms} ms`);
    // A command that keeps writing to the folder outlives the idle time and ends on its own.
    const busy = run("sh", ["-c", `for i in 1 2 3 4 5 6; do date > "${dir}/log"; sleep 1; done`], {
      timeoutMinutes: 1,
      wallClock: true,
      idle: { watch: dir, minutes: 0.05 },
    });
    assert.deepEqual([busy.status, busy.stalled, busy.timedOut], [0, false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
