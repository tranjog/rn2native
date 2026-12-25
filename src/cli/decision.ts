// rn2native decision approve <feature> <id> keep|fix --note "<one line>"
// rn2native decision approve <feature> --all-proposed --note "<one line>"
//
// Bug decisions are the owner's (#38): a `fix` changes what users see and becomes an accepted
// difference from the reference, so a rerun of port-plan must not flip it. The plan proposes each
// decision; the owner approves it here, at a terminal, into plans/<feature>.decisions (protected
// like plans/*.lock, changed only by Port-Decision commits). `plan check` then requires every plan
// decision to match an approved one; an unapproved one is listed as pending, not a stop.
// --all-proposed approves every pending decision as the plan proposes it, in one commit.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { planPath } from "./lock.ts";

import { HANDOFF_ENV } from "./handoff.ts";
import { commitPaths, parsePlan } from "./plan.ts";
import { withRepoLock } from "./repolock.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs, run } from "./util.ts";
import { featureRoot } from "./worktree.ts";

export const decisionsPath = (feature: string) => `plans/${feature}.decisions`;
/** The owner's one command for a feature's pending batch, or null when nothing is pending. */
export const approveAllCommand = (feature: string, pending: unknown[]): string | null =>
  pending.length ? `rn2native decision approve ${feature} --all-proposed --note "<one line>"` : null;
export const decisionTrailer = (feature: string, id: string) => `Port-Decision: ${feature}/${id}`;

export type Disposition = "keep" | "fix";
export type Approved = { id: string; disposition: Disposition; note: string; date: string };

const LINE = /^(\S+) \| (keep|fix) \| (.+) \| (\d{4}-\d{2}-\d{2})$/;

/** `<id> | keep|fix | <one line> | <date>` per line; blank and `#` lines are ignored. */
export const parseDecisions = (text: string): Map<string, Approved> => {
  const approved = new Map<string, Approved>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = LINE.exec(line);
    if (!m) throw new Stop("FAIL", { id: "decisions-format", message: `not a decision line: "${line}" (<id> | keep|fix | <note> | <yyyy-mm-dd>)` });
    approved.set(m[1], { id: m[1], disposition: m[2] as Disposition, note: m[3], date: m[4] });
  }
  return approved;
};

export const readDecisions = (root: string, feature: string): Map<string, Approved> => {
  const path = join(root, decisionsPath(feature));
  return existsSync(path) ? parseDecisions(readFileSync(path, "utf8")) : new Map();
};

const bugNumber = (id: string) => Number(id.split("-bug-")[1] ?? 0);

export const renderDecisions = (approved: Map<string, Approved>): string =>
  [
    "# Owner-approved bug decisions (rn2native decision approve). port-plan copies each into the plan as it is.",
    ...[...approved.values()].sort((a, b) => bugNumber(a.id) - bugNumber(b.id)).map((d) => `${d.id} | ${d.disposition} | ${d.note} | ${d.date}`),
    "",
  ].join("\n");

export type Proposed = { id: string; disposition: Disposition; text: string; ref: string };

/**
 * The plan's decisions against the approved ones: a different disposition fails (the plan must copy
 * it), and one with no approval is pending, for the owner.
 */
export const checkDecisions = (feature: string, proposed: Proposed[], approved: Map<string, Approved>): { mismatched: Failure[]; pending: Array<Proposed & { command: string }> } => {
  const mismatched: Failure[] = [];
  const pending: Array<Proposed & { command: string }> = [];
  for (const d of proposed) {
    const owner = approved.get(d.id);
    if (!owner) pending.push({ ...d, command: `rn2native decision approve ${feature} ${d.id} keep|fix --note "<one line>"` });
    else if (owner.disposition !== d.disposition)
      mismatched.push({ id: "decision-mismatch", message: `${d.id} is ${d.disposition} in the plan but the owner approved ${owner.disposition} (${owner.note}): copy the approved decision` });
  }
  return { mismatched, pending };
};

/** Whether plans/<feature>.decisions changed outside `rn2native decision approve` (uncommitted, or a commit without its trailer). */
export const decisionsTampered = (root: string, feature: string, base: string): boolean => {
  const path = decisionsPath(feature);
  const git = (...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 2 }).stdout;
  if (git("status", "--porcelain=v1", "--", path).trim()) return true;
  return git("log", "--format=%B%x01", `${base}..HEAD`, "--", path)
    .split("\x01")
    .map((body) => body.trim())
    .filter(Boolean)
    .some((body) => !/^Port-Decision: /m.test(body));
};

/** Every proposed decision not yet approved, approved as proposed with `note`; returns the ids it added. */
export const approveProposed = (proposed: Proposed[], approved: Map<string, Approved>, note: string, date: string): string[] => {
  const added: string[] = [];
  for (const d of proposed) {
    if (approved.has(d.id)) continue;
    approved.set(d.id, { id: d.id, disposition: d.disposition, note, date });
    added.push(d.id);
  }
  return added;
};

const ownerAtTTY = () => Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env[HANDOFF_ENV];

const approve = (args: string[], tty: boolean, today: string): Result => {
  const usage = 'rn2native decision approve <feature> <id> keep|fix --note "<one line>" | rn2native decision approve <feature> --all-proposed --note "<one line>"';
  const { options, flags, positional } = parseArgs(args, ["note"], ["all-proposed"]);
  if (flags.has("all-proposed")) return approveAll(positional, options.note, tty, today, usage);
  const [feature, id, disposition] = positional;
  if (positional.length !== 3 || !["keep", "fix"].includes(disposition) || !options.note?.trim()) throw new UsageError(usage);
  if (!new RegExp(`^${feature.replace(/\./g, "\\.")}-bug-\\d+$`).test(id)) throw new UsageError(`decision ids are ${feature}-bug-<n>`);
  if (/[|\n]/.test(options.note)) throw new UsageError("--note is one line without |");
  if (!tty) throw new Stop("BLOCKED", { id: "tty-required", message: "rn2native decision approve is the owner's: run it in a terminal" });
  const root = featureRoot(feature);
  const approved = readDecisions(root, feature);
  approved.set(id, { id, disposition: disposition as Disposition, note: options.note.trim(), date: today });
  const commit = withRepoLock(root, () => {
    writeFileSync(join(root, decisionsPath(feature)), renderDecisions(approved));
    return commitPaths(root, [decisionsPath(feature)], `decision: ${id} ${disposition}`, decisionTrailer(feature, id));
  });
  return result("decision approve", "PASS", [], { feature, id, disposition, decisions: decisionsPath(feature), commit });
};

const approveAll = (positional: string[], note: string | undefined, tty: boolean, today: string, usage: string): Result => {
  const [feature] = positional;
  if (positional.length !== 1 || !note?.trim()) throw new UsageError(usage);
  if (/[|\n]/.test(note)) throw new UsageError("--note is one line without |");
  if (!tty) throw new Stop("BLOCKED", { id: "tty-required", message: "rn2native decision approve is the owner's: run it in a terminal" });
  const root = featureRoot(feature);
  const file = join(root, planPath(feature));
  if (!existsSync(file)) throw new Stop("FAIL", { id: "plan-missing", message: `${planPath(feature)} doesn't exist: nothing is proposed yet` });
  const proposed = parsePlan(readFileSync(file, "utf8"), planPath(feature))
    .checkpoints.flatMap((cp) => cp.lines)
    .flatMap((l) => (l.kind === "decision" ? [{ id: l.id, disposition: l.disposition, text: l.text, ref: l.ref }] : []));
  const approved = readDecisions(root, feature);
  const added = approveProposed(proposed, approved, note.trim(), today);
  if (!added.length) return result("decision approve", "PASS", [], { feature, approved: [], decisions: decisionsPath(feature), commit: null });
  const trailers = added.map((id) => decisionTrailer(feature, id)).join("\n");
  const commit = withRepoLock(root, () => {
    writeFileSync(join(root, decisionsPath(feature)), renderDecisions(approved));
    return commitPaths(root, [decisionsPath(feature)], `decision: ${added.length} approved as proposed`, trailers);
  });
  const list = added.map((id) => ({ id, disposition: approved.get(id)?.disposition }));
  return result("decision approve", "PASS", [], { feature, approved: list, decisions: decisionsPath(feature), commit });
};

export const decision = (args: string[], tty = ownerAtTTY(), today = new Date().toISOString().slice(0, 10)): Result => {
  if (args[0] === "approve") return approve(args.slice(1), tty, today);
  throw new UsageError('rn2native decision approve <feature> <id> keep|fix --note "<one line>"');
};
