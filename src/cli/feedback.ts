// rn2native pr feedback <pr> [--issue <n>] [--platform ios|android] (tooling-contract.md §2, §8): the owner's
// comments on an open feature PR become a repair checkpoint at the end of the feature's plan, one
// `feedback` line per comment (§4), on the platform the comment points at (or both). With --issue,
// the issue's body and comments do instead, as `issue-<n>-repair-<k>`, and the PR may be merged: a
// fix to an accepted feature, which `rn2native run` lands as a follow-up PR. --platform puts every line on
// that platform. The full comments go to
// `checkpoint start`'s `feedback[]`, and the plan hash is recorded again (an Port-Plan commit).
// Comments already in the plan are skipped, so running it again only adds what's new.

import { ghRun } from "./gh.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, redact } from "./account.ts";
import { planPath } from "./lock.ts";
import { type Checkpoint, checkpointsOf, planCheck } from "./plan.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, writeArtifact } from "./util.ts";
import { featureRoot } from "./worktree.ts";

export type Comment = { id: number; kind: "review" | "inline" | "conversation"; author: string; body: string; path: string | null; line: number | null; url: string };

/**
 * Bodies `rn2native` itself posts (escalations, the PR, the panel's settled choices); they aren't feedback.
 * The panel's comments carry no signature before 2026-12-05, so their opening line matches too: they
 * are posted with the owner's gh login, and counted as the owner's feedback (PR 204).
 */
export const TOOL_SIGNATURE = /Opened by `rn2native (escalate|pr open)`|Posted by `rn2native run`'s panel|^Settled by the panel \(`/m;

export const gh = (root: string, args: string[]) => {
  const step = ghRun(args, { cwd: root, timeoutMinutes: 5 });
  if (step.missing || step.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh ${args.slice(0, 2).join(" ")} failed: ${step.stderr.trim() || "gh not found"}` });
  return step.stdout;
};

const jsonLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

/** Human comments on a PR: review bodies, inline review comments and conversation comments. */
export const fetchComments = (root: string, pr: number): Comment[] => {
  const jq = (fields: string) => `.[] | select(.user.type != "Bot") | {id, author: .user.login, body, url: .html_url${fields}}`;
  const reviews = jsonLines(gh(root, ["api", "--paginate", `repos/{owner}/{repo}/pulls/${pr}/reviews`, "--jq", jq("")]));
  const inline = jsonLines(gh(root, ["api", "--paginate", `repos/{owner}/{repo}/pulls/${pr}/comments`, "--jq", jq(", path, line: (.line // .original_line)")]));
  const conversation = jsonLines(gh(root, ["api", "--paginate", `repos/{owner}/{repo}/issues/${pr}/comments`, "--jq", jq("")]));
  return [
    ...reviews.map((c) => ({ ...c, kind: "review" as const, path: null, line: null })),
    ...inline.map((c) => ({ ...c, kind: "inline" as const, path: c.path ?? null, line: c.line ?? null })),
    ...conversation.map((c) => ({ ...c, kind: "conversation" as const, path: null, line: null })),
  ].filter((c) => (c.body ?? "").trim() && !TOOL_SIGNATURE.test(c.body));
};

/** An issue's body (as the issue's own id) and its human comments, as feedback. */
export const fetchIssue = (root: string, issue: number): Comment[] => {
  const view = JSON.parse(gh(root, ["api", `repos/{owner}/{repo}/issues/${issue}`, "--jq", "{id, author: .user.login, title, body, url: .html_url, pr: (.pull_request != null)}"])) as {
    id: number;
    author: string;
    title: string;
    body: string | null;
    url: string;
    pr: boolean;
  };
  if (view.pr) throw new Stop("BLOCKED", { id: "not-an-issue", message: `#${issue} is a pull request; run rn2native pr feedback ${issue}` });
  const jq = '.[] | select(.user.type != "Bot") | {id, author: .user.login, body, url: .html_url}';
  const comments = jsonLines(gh(root, ["api", "--paginate", `repos/{owner}/{repo}/issues/${issue}/comments`, "--jq", jq]));
  return [
    { id: view.id, kind: "conversation" as const, author: view.author, body: `${view.title}\n\n${view.body ?? ""}`, path: null, line: null, url: view.url },
    ...comments.map((c) => ({ ...c, kind: "conversation" as const, path: null, line: null })),
  ].filter((c) => (c.body ?? "").trim() && !TOOL_SIGNATURE.test(c.body));
};

/** Which platform a comment is about: its file's, or both. */
export const platformOf = (comment: Pick<Comment, "path">): "ios" | "android" | "both" =>
  comment.path?.startsWith("ios/") ? "ios" : comment.path?.startsWith("android/") ? "android" : "both";

/** A comment as one §4 feedback line's text: one line, no `|`, at most 240 characters. */
export const feedbackText = (comment: Pick<Comment, "body" | "path" | "line">) => {
  const where = comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""}: ` : "";
  const text = `${where}${comment.body.replace(/\s+/g, " ").replace(/\|/g, "/").trim()}`;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
};

/** The plan with a repair checkpoint for `comments` appended; returns the text and the checkpoint's name. */
export const appendRepair = (
  plan: string,
  checkpoints: Checkpoint[],
  source: number,
  comments: Comment[],
  options: { kind?: "pr" | "issue"; platform?: "ios" | "android" } = {},
): { text: string; name: string } => {
  const prefix = `${options.kind ?? "pr"}-${source}-repair-`;
  const n = checkpoints.filter((cp) => cp.name.startsWith(prefix)).length + 1;
  const name = `${prefix}${n}`;
  const lines = comments.map((c) => `- feedback: ${options.platform ?? platformOf(c)} | ${source}#${c.id} | ${redact(feedbackText(c), accountSecrets())}`);
  return { text: `${plan.trimEnd()}\n\n## ${name}\n${lines.join("\n")}\n`, name };
};

const USAGE = "rn2native pr feedback <pr> [--issue <n>] [--platform ios|android]";

/** `rn2native pr feedback`'s arguments; throws UsageError. */
export const feedbackArgs = (args: string[]): { pr: number; issue: number | null; platform: "ios" | "android" | null } => {
  const [prArg, ...rest] = args;
  const pr = Number(prArg);
  let issue: number | null = null;
  let platform: "ios" | "android" | null = null;
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === "--issue" && Number.isInteger(Number(value)) && Number(value) > 0 && issue === null) issue = Number(value);
    else if (flag === "--platform" && (value === "ios" || value === "android") && platform === null) platform = value;
    else throw new UsageError(USAGE);
  }
  if (!Number.isInteger(pr) || pr <= 0) throw new UsageError(USAGE);
  return { pr, issue, platform };
};

/** Whether a PR in `state` can take feedback: an open one, or a merged one when the feedback is an issue (a follow-up). */
export const feedbackAllowed = (state: string, issue: number | null): boolean => state === "OPEN" || (issue !== null && state === "MERGED");

/**
 * Writes `text` to the plan at `path` and runs `check`. A plan that fails keeps its old text: left
 * written, its comments would read as already in the plan, and a second run would add nothing.
 */
export const writeChecked = <R extends { status: string }>(path: string, before: string, text: string, check: () => R): R => {
  writeFileSync(path, text);
  const checked = check();
  if (checked.status !== "PASS") writeFileSync(path, before);
  return checked;
};

export const prFeedback = (args: string[]): Result => {
  const { pr, issue, platform } = feedbackArgs(args);
  const view = JSON.parse(gh(ROOT, ["pr", "view", String(pr), "--json", "headRefName,state"])) as { headRefName: string; state: string };
  const feature = view.headRefName.match(/^feature\/(.+)$/)?.[1];
  if (!feature) throw new Stop("BLOCKED", { id: "not-a-feature-pr", message: `PR #${pr} is from ${view.headRefName}, not a feature/<feature> branch` });
  if (!feedbackAllowed(view.state, issue))
    throw new Stop("BLOCKED", { id: "pr-not-open", message: `PR #${pr} is ${view.state.toLowerCase()}${view.state === "MERGED" ? ": put the fix in an issue and run rn2native pr feedback " + pr + " --issue <n>" : ""}` });
  const root = featureRoot(feature);
  const checkpoints = checkpointsOf(root, feature);
  const known = new Set(checkpoints.flatMap((cp) => cp.lines.flatMap((l) => (l.kind === "feedback" ? [l.id] : []))));
  const source = issue ?? pr;
  const fresh = (issue ? fetchIssue(root, issue) : fetchComments(root, pr)).filter((c) => !known.has(`${source}#${c.id}`));
  if (!fresh.length) return result("pr feedback", "PASS", [], { feature, checkpoints: [], note: "no new comments" });

  const before = readFileSync(join(root, planPath(feature)), "utf8");
  const { text, name } = appendRepair(before, checkpoints, source, fresh, {
    kind: issue ? "issue" : "pr",
    ...(platform ? { platform } : {}),
  });
  const on = (c: Comment) => platform ?? platformOf(c);
  const platforms = (["ios", "android"] as const).filter((p) => fresh.some((c) => on(c) === "both" || on(c) === p));
  for (const platform of platforms) {
    const forPlatform = fresh
      .filter((c) => on(c) === "both" || on(c) === platform)
      .map((c) => ({ id: `${source}#${c.id}`, author: c.author, kind: c.kind, path: c.path, line: c.line, url: c.url, body: redact(c.body, accountSecrets()) }));
    writeArtifact(join(root, "evidence/.rn2native/feedback", `${feature}__${name}__${platform}.json`), JSON.stringify(forPlatform, null, 2));
  }
  // Re-record the plan hash with the new checkpoint (an Port-Plan commit).
  const checked = writeChecked(join(root, planPath(feature)), before, text, () => planCheck(feature));
  if (checked.status !== "PASS") return { ...checked, command: "pr feedback" };
  return result("pr feedback", "PASS", [], { feature, plan: planPath(feature), commit: checked.data.commit, checkpoints: [{ name, platforms, comments: fresh.length }] });
};
