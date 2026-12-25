// src/cli/watchdog.ts: runs a command until a wall-clock deadline, for run()'s `wallClock`.
//
//   node watchdog.ts <deadline-epoch-ms> [--idle-ms <ms> --watch <dir>] <command> [args...]
//
// spawnSync's own timeout runs on the monotonic clock, which macOS stops while the Mac sleeps, so
// an agent worker that slept overnight ran for hours past `agent_timeout_minutes` (2026-11-22).
// This checks Date.now() instead, and at the deadline stops the command and every process under
// it (the gates and builds a worker started), exiting 124 as timeout(1) does. Processes that left
// the tree, such as an emulator `rn2native device prepare` started with `nohup … &` or a Gradle daemon,
// are re-parented already and keep running. On macOS it holds `caffeinate -i` while it runs, so
// idle sleep doesn't stall the worker mid-request (and `-s`, system sleep while on power). The
// command's stdio is inherited, so the caller captures it as if it ran the command itself.
//
// With `--idle-ms` and `--watch`, the command is also stopped once no file in the watched folder
// (or one level below it) has changed for that long: a stalled worker, whose transcript and command
// log stop growing, ends then rather than at the deadline (2026-11-28: workers that hung on a gate
// or an unreachable model sat out the whole 90 minutes). The idle time counts from the start.
//
// Exit codes: the command's own; 128 + n when signal n stopped it; 124 at the deadline; 125 when
// it went idle; 127 when the command can't be started. run() reads 124, 125 and 127
// (WATCHDOG_TIMED_OUT, WATCHDOG_STALLED, WATCHDOG_NOT_FOUND).

import { spawn, spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

const POLL_MS = 1_000;
const GRACE_MS = 10_000;

const argv = process.argv.slice(2);
const deadline = Number(argv.shift());
let idleMs = 0;
let watch = "";
while (argv[0] === "--idle-ms" || argv[0] === "--watch") {
  const flag = argv.shift();
  const value = argv.shift() ?? "";
  if (flag === "--idle-ms") idleMs = Number(value);
  else watch = value;
}
const [command, ...args] = argv;
if (!command || !Number.isFinite(deadline) || !Number.isFinite(idleMs) || (idleMs > 0) !== Boolean(watch)) {
  process.stderr.write("usage: watchdog.ts <deadline-epoch-ms> [--idle-ms <ms> --watch <dir>] <command> [args...]\n");
  process.exit(64);
}

const started = Date.now();
const child = spawn(command, args, { stdio: "inherit" });

/** The latest change to a file in `dir` or one level below it; 0 when there is none. */
const lastChange = (dir: string): number => {
  let latest = 0;
  const visit = (path: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return;
    }
    for (const name of names) {
      try {
        const stat = statSync(join(path, name));
        if (stat.isDirectory()) {
          if (depth < 1) visit(join(path, name), depth + 1);
        } else latest = Math.max(latest, stat.mtimeMs);
      } catch {
        // Gone between the listing and the stat.
      }
    }
  };
  visit(dir, 0);
  return latest;
};

/** `root` and its live descendants, deepest first, from `ps`'s parent links. */
const tree = (root: number): number[] => {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const walk = (pid: number): number[] => [...(children.get(pid) ?? []).flatMap(walk), pid];
  return walk(root);
};

/** Signals `pids` (by default the command's tree as it is now); the pids signalled. */
const stopTree = (signal: NodeJS.Signals, pids = child.pid ? tree(child.pid) : []) => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone already.
    }
  }
  return pids;
};

// `caffeinate -w` ends with the watchdog; unref'd so it never keeps the watchdog alive.
if (process.platform === "darwin") {
  const awake = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore", detached: true });
  awake.on("error", () => {});
  awake.unref();
}

let timedOut = false;
let stalled = false;
let stopping: number[] = [];
const timer = setInterval(() => {
  if (timedOut || stalled) return;
  const now = Date.now();
  const idleSince = idleMs > 0 ? Math.max(started, lastChange(watch)) : 0;
  if (idleMs > 0 && now - idleSince >= idleMs) {
    stalled = true;
    process.stderr.write(`watchdog: ${command} changed nothing in ${watch} for ${Math.round(idleMs / 60_000)} minutes; stopping it\n`);
  } else if (now >= deadline) {
    timedOut = true;
    process.stderr.write(`watchdog: ${command} passed its deadline (${new Date(deadline).toISOString()}); stopping it\n`);
  } else return;
  // The same pids get the SIGKILL: a child whose parent exits on the SIGTERM is re-parented, and a
  // fresh walk from the command would miss it.
  stopping = stopTree("SIGTERM");
  setTimeout(() => stopTree("SIGKILL", stopping), GRACE_MS).unref();
}, POLL_MS);

// A stop sent to the watchdog (spawnSync's backstop timeout, Ctrl-C) reaches the command's tree.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stopTree(signal));

child.on("error", (error: NodeJS.ErrnoException) => {
  clearInterval(timer);
  process.stderr.write(`watchdog: ${command}: ${error.message}\n`);
  process.exit(error.code === "ENOENT" ? 127 : 1);
});
child.on("exit", (code, signal) => {
  clearInterval(timer);
  if (timedOut || stalled) {
    // The command went on the SIGTERM; what it started may not have.
    stopTree("SIGKILL", stopping);
    process.exit(timedOut ? 124 : 125);
  }
  process.exit(code ?? (signal ? 128 + constants.signals[signal] : 1));
});
