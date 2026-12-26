import { spawnSync } from "node:child_process";
import { type Run, run } from "./util.ts";

/**
 * Every `gh` call rn2native makes goes through `ghRun` here. A dropped connection to GitHub stopped `rn2native run`
 * twice on 2026-11-29 ("error connecting to api.github.com", "TLS handshake timeout"), each time
 * between steps, when rn2native only read whether the feature's PR was open. GitHub is back within minutes
 * of such a drop, so the call waits and tries again before it fails.
 */

/** gh's messages when the request never reached GitHub: safe to send again, even a write. */
export const GH_UNSENT = /error connecting to|TLS handshake timeout|no such host|dial tcp|connection refused|network is unreachable/i;
/** gh's messages when GitHub may have had the request but the answer didn't come back whole. */
export const GH_UNANSWERED = /i\/o timeout|timeout awaiting|context deadline exceeded|connection reset|unexpected EOF|HTTP 50[234]|50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)/i;

/** Seconds to wait before each new attempt (about 8 minutes in all, then the call fails). */
export const GH_WAITS_SECONDS = [15, 30, 60, 120, 240];

/**
 * Calls that create something: sent twice, they'd make two. They're tried again only when the first
 * never reached GitHub. Every other call rn2native makes reads, or sets a state (`pr edit`, `pr ready`).
 */
const creates = (args: string[]) => ["pr create", "pr comment", "issue create", "issue comment"].includes(args.slice(0, 2).join(" "));

/** Whether a failed `attempt` of `gh args` is worth trying again after a wait. */
export const ghRetryable = (args: string[], attempt: Run): boolean => {
  if (attempt.missing || attempt.status === 0) return false;
  if (GH_UNSENT.test(attempt.stderr)) return true;
  return !creates(args) && (attempt.timedOut || GH_UNANSWERED.test(attempt.stderr));
};

export type GhDeps = { run: typeof run; sleep: (seconds: number) => void };
const defaults: GhDeps = { run, sleep: (seconds) => void spawnSync("sleep", [String(seconds)]) };

/** `gh args`, tried again after a wait while GitHub can't be reached; the last attempt's result. */
/**
 * Whether the repository has a remote: a project kept only on this machine has no PRs, so the PR
 * lists are empty rather than gh's "no git remotes found". Opening a PR needs one.
 */
export const hasRemote = (cwd: string): boolean => run("git", ["remote"], { cwd, timeoutMinutes: 1 }).stdout.trim() !== "";

export const ghRun = (args: string[], options: { cwd?: string; timeoutMinutes?: number; input?: string } = {}, deps: GhDeps = defaults): Run => {
  let attempt = deps.run("gh", args, options);
  for (const seconds of GH_WAITS_SECONDS) {
    if (!ghRetryable(args, attempt)) break;
    deps.sleep(seconds);
    attempt = deps.run("gh", args, options);
  }
  return attempt;
};
