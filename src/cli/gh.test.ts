// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GH_WAITS_SECONDS, ghRetryable, ghRun, hasRemote } from "./gh.ts";
import type { Run } from "./util.ts";

const ok: Run = { status: 0, stdout: "[]", stderr: "", timedOut: false, missing: false, ms: 1 };
const failed = (stderr: string, extra: Partial<Run> = {}): Run => ({ status: 1, stdout: "", stderr, timedOut: false, missing: false, ms: 1, ...extra });
const unreachable = failed("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com");
const handshake = failed('Post "https://api.github.com/graphql": net/http: TLS handshake timeout');
const gateway = failed("HTTP 502: Bad Gateway (https://api.github.com/graphql)");

/** ghRun with `attempts` answered in turn; the calls made and the waits slept. */
const scripted = (args: string[], attempts: Run[]) => {
  const calls: string[][] = [];
  const slept: number[] = [];
  const last = ghRun(args, {}, {
    run: (command, argv) => {
      calls.push([command, ...argv]);
      return attempts[Math.min(calls.length - 1, attempts.length - 1)];
    },
    sleep: (seconds) => void slept.push(seconds),
  });
  return { last, calls, slept };
};

test("a gh call that can't reach GitHub waits and tries again, and returns the answer once it comes", () => {
  const { last, calls, slept } = scripted(["pr", "list", "--json", "url"], [unreachable, handshake, ok]);
  assert.equal(last.status, 0);
  assert.equal(calls.length, 3);
  assert.deepEqual(slept, GH_WAITS_SECONDS.slice(0, 2));
});

test("a gh call gives up after the last wait, with the last attempt's error", () => {
  const { last, calls, slept } = scripted(["pr", "view", "1"], [unreachable]);
  assert.equal(last.status, 1);
  assert.match(last.stderr, /error connecting/);
  assert.equal(calls.length, GH_WAITS_SECONDS.length + 1);
  assert.deepEqual(slept, GH_WAITS_SECONDS);
});

test("a refusal from GitHub, or gh missing, fails at once", () => {
  assert.equal(scripted(["pr", "list"], [failed("HTTP 401: Bad credentials")]).calls.length, 1);
  assert.equal(scripted(["pr", "list"], [failed("could not find pull request")]).calls.length, 1);
  assert.equal(scripted(["pr", "list"], [failed("", { status: null, missing: true })]).calls.length, 1);
});

test("a call that creates something is sent again only when the first never reached GitHub", () => {
  // Sent twice, a create or a comment would make two.
  assert.equal(ghRetryable(["pr", "create", "--draft"], unreachable), true);
  assert.equal(ghRetryable(["pr", "comment", "url"], handshake), true);
  assert.equal(ghRetryable(["pr", "create"], gateway), false);
  assert.equal(ghRetryable(["pr", "comment", "url"], failed("", { status: null, timedOut: true })), false);
  // Reads and state changes are safe to send again whatever went wrong on the way back.
  assert.equal(ghRetryable(["pr", "list"], gateway), true);
  assert.equal(ghRetryable(["pr", "edit", "url"], failed("read: connection reset by peer")), true);
  assert.equal(ghRetryable(["api", "repos/{owner}/{repo}/pulls/1/reviews"], failed("", { status: null, timedOut: true })), true);
});

test("a repository kept only on this machine has no remote, so no PRs to list", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-remote-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  assert.equal(hasRemote(dir), false);
  execFileSync("git", ["remote", "add", "origin", "https://example.com/app.git"], { cwd: dir });
  assert.equal(hasRemote(dir), true);
});
