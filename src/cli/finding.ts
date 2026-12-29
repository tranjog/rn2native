// rn2native finding answer <run-id> <finding-id> --note "<one line>" --ref <path:line> (tooling-contract.md §6).
// rn2native finding reject <run-id> <finding-id> --reason "<one line>" (the owner's, at a TTY; §2).
//
// The porter's reply to a review finding that the reference, the plan or native's own design
// already settles, so it doesn't write code just to quiet a reviewer. The answer goes into the next
// review's packet; the reviewer drops the finding or restates it, and a restated finding comes back
// as `disputed-finding`, which the porter escalates (`review-dispute`). Answers are listed in the
// checkpoint's summary for the owner.
//
// The owner settles a finding the reviewer is wrong about, disputed or not, with `rn2native finding
// reject`: later reviews get it as `rejected` and don't check or raise it again. It needs a TTY, so
// an agent can't run it. Rejections are listed in the summary and the PR body.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, findSecrets } from "./account.ts";
import { findRun, gateHistory } from "./gate.ts";
import { HANDOFF_ENV } from "./handoff.ts";
import { refExists } from "./plan.ts";
import { type Answer, type Finding, type Rejection, answersPath, readAnswers, readRejections, rejectionsPath } from "./review.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs, writeArtifact } from "./util.ts";

/** The failures of the run's last review gate that failed, with its cycle, or null. */
export const lastReview = (root: string, runId: string): { cycle: number; failures: Failure[] } | null => {
  const last = gateHistory(root, runId)
    .filter((r) => r.gate === "review")
    .at(-1);
  if (!last || last.status !== "FAIL") return null;
  const path = join(root, "evidence/runs", runId, `gate-${last.cycle}`, "result.json");
  return existsSync(path) ? { cycle: last.cycle, failures: JSON.parse(readFileSync(path, "utf8")).failures } : null;
};

/** Why `failure` can't be answered, or null when it can (pure, for tests). */
export const unanswerable = (failure: Failure | undefined, findingId: string, cycle: number, answers: Answer[]): Failure | null => {
  if (!failure) return { id: "finding-unknown", message: `the last review has no finding ${findingId}` };
  if (failure.id === "disputed-finding")
    return { id: "finding-disputed", message: `${findingId} restates answer ${String(failure.answer)}: escalate review-dispute` };
  if (failure.needs) return { id: "finding-outside", message: `${findingId} needs a ${String(failure.needs)} change: escalate protected-change` };
  if (answers.some((a) => a.cycle === cycle && a.finding_id === findingId)) return { id: "finding-answered", message: `${findingId} is already answered: run the gate` };
  return null;
};

/** Why `failure` can't be rejected, or null when it can (pure, for tests). */
export const unrejectable = (failure: Failure | undefined, findingId: string, cycle: number, rejections: Rejection[]): Failure | null => {
  if (!failure) return { id: "finding-unknown", message: `the last review has no finding ${findingId}` };
  if (rejections.some((r) => r.cycle === cycle && r.finding_id === findingId)) return { id: "finding-rejected", message: `${findingId} is already rejected: run the gate` };
  return null;
};

/** The finding a review failure carries. */
const findingOf = (f: Failure): Finding => ({
  severity: f.severity as Finding["severity"],
  rule: (f.rule as string | null) ?? null,
  rn_ref: (f.rn_ref as string | null) ?? null,
  locations: (f.locations as string[]) ?? [],
  problem: f.message,
  fix: String(f.fix ?? ""),
});

const answer = (args: string[]): Result => {
  const usage = 'rn2native finding answer <run-id> <finding-id> --note "<one line>" --ref <path:line>';
  const { options, positional } = parseArgs(args, ["note", "ref"]);
  if (positional.length !== 2 || !options.note?.trim() || !options.ref) throw new UsageError(usage);
  const [runId, findingId] = positional;
  const note = options.note.trim();
  if (note.includes("\n") || note.length > 400) throw new UsageError(`--note is one line of at most 400 characters: ${usage}`);
  const { root } = findRun(runId);
  if (!refExists(root)(options.ref)) throw new UsageError(`--ref ${options.ref} isn't an existing path:line in the worktree`);
  // The note goes to the next reviewer (AGENTS.md).
  const secrets = findSecrets(note, accountSecrets());
  if (secrets.length) throw new Stop("BLOCKED", { id: "redaction", message: `the note looks like it holds a secret (${[...new Set(secrets)].join(", ")})` });

  const review = lastReview(root, runId);
  if (!review) throw new Stop("BLOCKED", { id: "finding-unknown", message: `${runId}'s last review gate didn't fail: there's nothing to answer` });
  const answers = readAnswers(root, runId);
  const failure = review.failures.find((f) => f.finding_id === findingId);
  const refused = unanswerable(failure, findingId, review.cycle, answers);
  if (refused) throw new Stop("BLOCKED", refused);

  const f = failure!;
  const record: Answer = {
    id: `A${answers.length + 1}`,
    cycle: review.cycle,
    finding_id: findingId,
    kind: String(f.review),
    finding: findingOf(f),
    note,
    ref: options.ref,
    at: new Date().toISOString(),
  };
  writeArtifact(join(root, answersPath(runId)), JSON.stringify([...answers, record], null, 2));
  return result("finding answer", "PASS", [], { answer: record.id, answers: answersPath(runId) }, { run_id: runId });
};

const reject = (args: string[], tty: boolean): Result => {
  const usage = 'rn2native finding reject <run-id> <finding-id> --reason "<one line>"';
  // The owner's call (AGENTS.md): an agent's shell has no TTY.
  if (!tty) throw new Stop("BLOCKED", { id: "tty-required", message: "rn2native finding reject is the owner's: run it in a terminal" });
  const { options, positional } = parseArgs(args, ["reason"]);
  if (positional.length !== 2 || !options.reason?.trim()) throw new UsageError(usage);
  const [runId, findingId] = positional;
  const reason = options.reason.trim();
  if (reason.includes("\n") || reason.length > 400) throw new UsageError(`--reason is one line of at most 400 characters: ${usage}`);
  const { root } = findRun(runId);
  // The reason goes to later reviewers (AGENTS.md).
  const secrets = findSecrets(reason, accountSecrets());
  if (secrets.length) throw new Stop("BLOCKED", { id: "redaction", message: `the reason looks like it holds a secret (${[...new Set(secrets)].join(", ")})` });

  const review = lastReview(root, runId);
  if (!review) throw new Stop("BLOCKED", { id: "finding-unknown", message: `${runId}'s last review gate didn't fail: there's nothing to reject` });
  const rejections = readRejections(root, runId);
  const failure = review.failures.find((f) => f.finding_id === findingId);
  const refused = unrejectable(failure, findingId, review.cycle, rejections);
  if (refused) throw new Stop("BLOCKED", refused);

  const f = failure!;
  const record: Rejection = {
    id: `R${rejections.length + 1}`,
    cycle: review.cycle,
    finding_id: findingId,
    kind: String(f.review),
    finding: findingOf(f),
    answer: (f.answer as string | undefined) ?? null,
    reason,
    at: new Date().toISOString(),
  };
  writeArtifact(join(root, rejectionsPath(runId)), JSON.stringify([...rejections, record], null, 2));
  return result("finding reject", "PASS", [], { rejection: record.id, rejections: rejectionsPath(runId) }, { run_id: runId });
};

// A worker under `rn2native agent run` has RN2NATIVE_AGENT_RUN set, even in a terminal.
const ownerAtTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env[HANDOFF_ENV];

export const finding = (args: string[], tty = ownerAtTTY()): Result => {
  if (args[0] === "answer") return answer(args.slice(1));
  if (args[0] === "reject") return reject(args.slice(1), tty);
  throw new UsageError('rn2native finding answer <run-id> <finding-id> --note "<one line>" --ref <path:line> | rn2native finding reject <run-id> <finding-id> --reason "<one line>"');
};
