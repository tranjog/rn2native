// rn2native pr harvest <pr> [--open] (TOOLING_CONTRACT §2, script-only; run by the owner after a merge).
//
// Turns a merged PR's review comments into proposed edits to the standing rules: AGENTS.md files,
// the architecture docs, the architecture lint rules and the skills. A `port-harvest` worker (role
// from .rn2native/agents.json) works in its own worktree on branch harvest/pr-<n> from main, edits
// only those files, and accounts for every comment in evidence/harvest/proposals.json: a rule
// change, or `no-rule` with a reason. rn2native validates that (one retry), commits on the branch, and
// with --open pushes it and opens a PR for the owner. Without --open nothing leaves the machine
// except the comments sent to the model.

import { ghRun } from "./gh.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, findSecrets, redact } from "./account.ts";
import { agentRun } from "./agent.ts";
import { type Comment, fetchComments, gh } from "./feedback.ts";
import { commitPaths } from "./plan.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs, run, writeArtifact } from "./util.ts";
import { mainRoot } from "./worktree.ts";
import { tool } from "../home.ts";

/** The standing rules a harvest may change. */
export const HARVEST_PATHS: RegExp[] = [
  /^(ios\/|android\/)?AGENTS\.md$/,
  /^docs\/architecture-(ios|android)\.md$/,
  /^\.swiftlint\.yml$/,
  /^android\/app\/src\/test\/kotlin\/com\/mobilitymanual\/mobility\/ArchitectureTest\.kt$/,
  /^\.agents\/skills\/mm-[a-z-]+\/SKILL\.md$/,
];

export type Proposal = { comment: number; decision: "rule" | "no-rule"; files: string[]; summary: string };

/** Checks rn2native-harvest/1 against the comments and the files the worker changed. */
export const validateProposals = (parsed: unknown, comments: Array<Pick<Comment, "id">>, changed: string[]): { proposals: Proposal[]; errors: string[] } => {
  const errors: string[] = [];
  const outside = changed.filter((path) => !HARVEST_PATHS.some((p) => p.test(path)));
  if (outside.length) errors.push(`changed files outside the rules a harvest may edit: ${outside.join(", ")}`);
  const proposals = (parsed as { schema?: string; proposals?: unknown })?.proposals;
  if ((parsed as { schema?: string })?.schema !== "rn2native-harvest/1" || !Array.isArray(proposals)) return { proposals: [], errors: [...errors, 'proposals.json must be { "schema": "rn2native-harvest/1", "proposals": [...] }'] };
  const seen = new Set<number>();
  proposals.forEach((p: Proposal, i) => {
    const at = `proposals[${i}]`;
    if (!comments.some((c) => c.id === p?.comment)) errors.push(`${at}.comment ${p?.comment} isn't one of the comments`);
    if (seen.has(p?.comment)) errors.push(`${at}: comment ${p.comment} appears twice`);
    seen.add(p?.comment);
    if (p?.decision !== "rule" && p?.decision !== "no-rule") errors.push(`${at}.decision must be rule or no-rule`);
    if (typeof p?.summary !== "string" || !p.summary.trim()) errors.push(`${at}.summary is empty`);
    if (!Array.isArray(p?.files)) errors.push(`${at}.files must be a list`);
    else if (p.decision === "rule" && (!p.files.length || p.files.some((f) => !changed.includes(f)))) errors.push(`${at}: a rule names the files it changed`);
  });
  for (const c of comments) if (!seen.has(c.id)) errors.push(`comment ${c.id} has no proposal`);
  const named = new Set(proposals.flatMap((p: Proposal) => (Array.isArray(p?.files) ? p.files : [])));
  for (const path of changed) if (!named.has(path)) errors.push(`${path} changed but no proposal names it`);
  return { proposals: errors.length ? [] : (proposals as Proposal[]), errors };
};

const git = (root: string, ...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 5 });
const changedIn = (root: string) =>
  git(root, "status", "--porcelain=v1", "-uall")
    .stdout.split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^.* -> /, ""));

const removeWorktree = (main: string, path: string, branch: string) => {
  git(main, "worktree", "remove", "--force", path);
  git(main, "branch", "-D", branch);
};

export const prHarvest = (args: string[]): Result => {
  const { flags, positional } = parseArgs(args, [], ["open"]);
  const pr = Number(positional[0]);
  if (positional.length !== 1 || !Number.isInteger(pr) || pr <= 0) throw new UsageError("rn2native pr harvest <pr> [--open]");
  const main = mainRoot();
  const view = JSON.parse(gh(main, ["pr", "view", String(pr), "--json", "state,title"])) as { state: string; title: string };
  if (view.state !== "MERGED") throw new Stop("BLOCKED", { id: "pr-not-merged", message: `PR #${pr} is ${view.state.toLowerCase()}; harvest runs after the merge` });
  const comments = fetchComments(main, pr).map((c) => ({ ...c, body: redact(c.body, accountSecrets()) }));
  if (!comments.length) return result("pr harvest", "PASS", [], { pr, comments: 0, branch: null, note: "the PR has no review comments" });
  // Nothing secret goes to a model (AGENTS.md).
  const secrets = comments.flatMap((c) => findSecrets(c.body, accountSecrets()));
  if (secrets.length) throw new Stop("BLOCKED", { id: "redaction", message: `a comment looks like it holds a secret (${[...new Set(secrets)].join(", ")}); nothing was sent` });

  const branch = `harvest/pr-${pr}`;
  const path = join(main, ".worktrees", `harvest-pr-${pr}`);
  if (existsSync(path) || git(main, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).status === 0)
    throw new Stop("BLOCKED", { id: "harvest-exists", message: `${branch} already exists; review or delete it first` });
  const add = git(main, "worktree", "add", "-b", branch, path, "main");
  if (add.status !== 0) throw new Stop("INFRA", { id: "worktree-failed", message: add.stderr.trim() });

  const commentsFile = "evidence/harvest/comments.json";
  const proposalsFile = "evidence/harvest/proposals.json";
  writeArtifact(join(path, commentsFile), JSON.stringify({ pr, title: view.title, comments: comments.map(({ id, kind, path: file, line, body }) => ({ id, kind, path: file, line, body })) }, null, 2));
  const base = `Harvest PR #${pr}: the comments are in ${commentsFile}. Write ${proposalsFile}. Paths are relative to the repository root (your working directory).`;
  let prompt = base;
  let errors: string[] = [];
  let proposals: Proposal[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const agent = agentRun(["--skill", "port-harvest", "--prompt", prompt], path);
    if (agent.status !== "PASS") {
      removeWorktree(main, path, branch);
      return { ...agent, command: "pr harvest" };
    }
    const file = join(path, proposalsFile);
    let parsed: unknown = null;
    try {
      parsed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    } catch {
      parsed = null;
    }
    const checked = validateProposals(parsed, comments, changedIn(path));
    if (!checked.errors.length) {
      proposals = checked.proposals;
      errors = [];
      break;
    }
    errors = checked.errors;
    prompt = `${base}\nYour previous attempt was rejected: ${errors.join("; ")}. Fix it.`;
  }
  if (errors.length) return result("pr harvest", "INVALID", [{ id: "harvest-invalid", message: errors.join("; ") }], { pr, branch, worktree: path });

  const changed = changedIn(path);
  if (!changed.length) {
    removeWorktree(main, path, branch);
    return result("pr harvest", "PASS", [], { pr, comments: comments.length, branch: null, proposals });
  }
  const linted = run(tool("lint"), ["--changed"], { cwd: path });
  if (linted.status !== 0) return result("pr harvest", "FAIL", [{ id: "lint", message: "the proposed rule changes don't pass rn2native lint; see the worktree" }], { pr, branch, worktree: path, proposals });
  const commit = commitPaths(path, changed, `harvest: rules from PR #${pr}`, `Port-Harvest: pr-${pr}`);
  const body = [
    `Proposed rule changes from the review comments on #${pr} (\`rn2native pr harvest\`). Each comment either changed a rule or was judged specific to that PR.`,
    "",
    ...proposals.map((p) => {
      const c = comments.find((x) => x.id === p.comment)!;
      return `- [comment](${c.url}) → ${p.decision === "rule" ? p.files.map((f) => `\`${f}\``).join(", ") : "no rule"}: ${p.summary}`;
    }),
    "",
    "🤖 Opened by `rn2native pr harvest`; only the owner merges.",
  ].join("\n");
  writeArtifact(join(path, "evidence/harvest/pr-body.md"), body);
  if (!flags.has("open")) return result("pr harvest", "PASS", [], { pr, branch, worktree: path, commit, changed, proposals, url: null });

  const push = git(path, "push", "-u", "origin", `${branch}:${branch}`);
  if (push.status !== 0) throw new Stop("INFRA", { id: "push-failed", message: push.stderr.trim().split("\n").pop() ?? "git push failed" });
  const create = ghRun(["pr", "create", "--base", "main", "--head", branch, "--title", `harvest: rules from PR #${pr}`, "--body-file", "-"], { cwd: path, timeoutMinutes: 5, input: body });
  if (create.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: create.stderr.trim() });
  return result("pr harvest", "PASS", [], { pr, branch, commit, changed, proposals, url: create.stdout.trim().split("\n").pop() });
};
