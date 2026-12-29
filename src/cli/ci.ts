// rn2native ci [--tier push|pr] [--base <rev>] [--update-pr] (#64, tooling-contract.md §2).
//
// The checks GitHub Actions used to run, run locally. .rn2native/checks.json lists them with the
// paths each one reads; a check runs only when the branch (merge base with origin/main..HEAD)
// changed one of them, so a Markdown-only change runs nothing. A check that passed on an earlier
// commit of the branch, with none of its paths changed since, isn't run again.
//
// Tiers: `push` (the pre-push hook on a branch without an open PR) runs the quick checks and lints
// changed files; `pr` (rn2native pr open, and the hook when the branch has an open PR) adds the full lint
// and the iOS and Android builds. Those scaffold a throwaway feature, so the templates are built
// and linted too, in a detached worktree (.worktrees/ci) that keeps its build output between runs.
//
// Each run is recorded in <git-common-dir>/rn2native/ci/<commit>.json. `--update-pr` writes the checklist
// into the open PR's body, between the rn2native-ci markers (.github/pull_request_template.md).

import { appIdentity, rnAppDir, rnAppPath, usesGraphql } from "../app.ts";
import { ghRun, hasRemote } from "./gh.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";

import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { type Run, branchBase, parseArgs, run, stamp, writeArtifact } from "./util.ts";
import { mainRoot } from "./worktree.ts";
import { configFile, script, tool } from "../home.ts";
import { ciSetup } from "./ci-setup.ts";

export type Tier = "push" | "pr";
export const TIERS: Tier[] = ["push", "pr"];
const rank = (tier: Tier) => TIERS.indexOf(tier);

export type CheckDef = { id: string; title: string; tiers: Tier[]; paths: string[]; ignore?: string[] };
export type Entry = { id: string; title: string; tier: Tier; status: "passed" | "failed" | "skipped" | "not-run"; at?: string; reason?: string; artifact?: string; ms?: number };
export type CiRecord = { schema: "rn2native-ci/1"; commit: string; base: string; tier: Tier; at: string; checks: Entry[]; tools: Record<string, string> };

export const CHECKS_FILE = ".rn2native/checks.json";
export const START = "<!-- rn2native-ci:start -->";
export const END = "<!-- rn2native-ci:end -->";

export const loadChecks = (root: string): CheckDef[] => JSON.parse(readFileSync(configFile("checks.json", root), "utf8")).checks;

/** The changed files a check reads. */
export const relevantFiles = (check: CheckDef, files: string[]) =>
  files.filter((file) => check.paths.some((glob) => matchesGlob(file, glob)) && !(check.ignore ?? []).some((glob) => matchesGlob(file, glob)));

/** An earlier commit's record and the files changed between it and HEAD. */
export type Prior = { commit: string; record: CiRecord; changedSince: string[] };

/**
 * What to do with one check: skip it (no relevant changes on the branch), reuse a pass from an
 * earlier commit (a pass of the same or a fuller tier, and none of its paths changed since), or run it.
 */
export const decide = (check: CheckDef, tier: Tier, branchFiles: string[], priors: Prior[]): { action: "skip" } | { action: "reuse"; entry: Entry } | { action: "run" } => {
  if (!relevantFiles(check, branchFiles).length) return { action: "skip" };
  for (const prior of priors) {
    const entry = prior.record.checks.find((e) => e.id === check.id && e.status === "passed" && rank(e.tier) >= rank(tier));
    if (entry && !relevantFiles(check, prior.changedSince).length) return { action: "reuse", entry: { ...entry, at: entry.at ?? prior.commit } };
  }
  return { action: "run" };
};

// --- Checklist ---------------------------------------------------------------------------

const short = (sha: string) => sha.slice(0, 7);

const line = (check: CheckDef, entry: Entry | undefined, commit: string): string => {
  if (!entry || entry.status === "not-run") return `- [ ] ${check.title}: not run${entry?.reason ? ` (${entry.reason})` : ""}`;
  if (entry.status === "skipped") return `- [x] ${check.title}: skipped, no relevant changes`;
  if (entry.status === "failed") return `- [ ] ${check.title}: **failed**${entry.reason ? `: ${entry.reason}` : ""}`;
  const where = entry.at && entry.at !== commit ? ` at \`${short(entry.at)}\`, no relevant changes since` : "";
  return `- [x] ${check.title}: passed${where}`;
};

/** The PR's checklist, between the rn2native-ci markers. Without a record, every box is open. */
export const renderChecklist = (checks: CheckDef[], record: CiRecord | null, commit: string): string => {
  const header = record
    ? `\`rn2native ci --tier ${record.tier}\` on \`${short(record.commit)}\`${record.commit === commit ? "" : ` (the PR head is \`${short(commit)}\`; run it again)`}, ${record.at.replace(/:\d\d\.\d+Z$/, "Z").replace("T", " ")}.`
    : "No local checks recorded for this commit: run `rn2native ci --update-pr`.";
  const entries = new Map((record?.checks ?? []).map((e) => [e.id, e]));
  const lines = checks.map((check) => {
    const entry = entries.get(check.id);
    if (!entry && record && !check.tiers.includes(record.tier)) return line(check, { id: check.id, title: check.title, tier: record.tier, status: "not-run", reason: `not in the ${record.tier} tier` }, commit);
    return line(check, record && record.commit === commit ? entry : undefined, commit);
  });
  return [START, "## Local checks", "", header, "", ...lines, END].join("\n");
};

/** Replaces the body's checklist, or adds one before the closing 🤖 line (or at the end). */
export const withChecklist = (body: string, checklist: string): string => {
  const start = body.indexOf(START);
  const end = body.indexOf(END);
  if (start >= 0 && end > start) return body.slice(0, start) + checklist + body.slice(end + END.length);
  const footer = body.lastIndexOf("\n🤖 ");
  if (footer >= 0) return `${body.slice(0, footer)}\n${checklist}\n${body.slice(footer)}`;
  return `${body.replace(/\s*$/, "")}\n\n${checklist}\n`;
};

// --- Git ---------------------------------------------------------------------------------

const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, timeoutMinutes: 5 });
const lines = (step: Run) => step.stdout.split("\n").filter(Boolean);

export const recordDir = (root: string) => join(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim(), "rn2native/ci");
export const readRecord = (root: string, commit: string): CiRecord | null => {
  const path = join(recordDir(root), `${commit}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as CiRecord) : null;
};

// --- Running ----------------------------------------------------------------------------

const tail = (step: Run, n = 3) => (step.missing ? "command not found" : step.timedOut ? "timed out" : (step.stderr || step.stdout).trim().split("\n").slice(-n).join(" "));

type Step = { cmd: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv };
type Outcome = { ok: boolean; reason?: string; log: string };

const runSteps = (steps: Step[]): Outcome => {
  let log = "";
  for (const step of steps) {
    const r = run(step.cmd, step.args, { cwd: step.cwd, env: step.env });
    log += `$ ${step.cmd} ${step.args.join(" ")}  (in ${step.cwd})\n${r.stdout}\n${r.stderr}\n`;
    if (r.status !== 0) return { ok: false, reason: `${step.cmd.split("/").pop()} ${step.args[0] ?? ""} failed: ${tail(r)}`, log };
  }
  return { ok: true, log };
};

/** rn2native lint prints rn2native-result/1; its findings become the reason. */
const lintStep = (cwd: string, args: string[]): Outcome => {
  const r = run(tool("lint"), args, { cwd });
  const log = `$ rn2native lint ${args.join(" ")}  (in ${cwd})\n${r.stdout}\n${r.stderr}\n`;
  if (r.status === 0) return { ok: true, log };
  try {
    const out = JSON.parse(r.stdout) as Result;
    const first = out.failures.slice(0, 3).map((f) => (f.file ? `${f.file}:${f.line}: ${f.message}` : f.message));
    return { ok: false, reason: `${out.failures_total} finding${out.failures_total === 1 ? "" : "s"}: ${first.join("; ")}`, log };
  } catch {
    return { ok: false, reason: `rn2native lint failed: ${tail(r)}`, log };
  }
};

const CI_FEATURE = "template.check";
// Two routes, so the registries' generated code (one case with several routes) is linted and built.
const CI_ROUTES = "templateCheck,templateCheckDetail";
const CI_WORKTREE = ".worktrees/ci";

/**
 * The detached worktree at `commit` with a throwaway feature scaffolded, as CI built it. Ignored
 * build output stays between runs, so builds there are incremental.
 */
const prepareWorktree = (root: string, commit: string): string => {
  const main = mainRoot(root);
  const path = join(main, CI_WORKTREE);
  if (!existsSync(path)) {
    git(main, "worktree", "prune");
    const add = git(main, "worktree", "add", "--detach", path, commit);
    if (add.status !== 0) throw new Stop("INFRA", { id: "ci-worktree-failed", message: add.stderr.trim() || "git worktree add failed" });
  } else {
    const reset = git(path, "checkout", "--detach", "--force", commit);
    if (reset.status !== 0) throw new Stop("INFRA", { id: "ci-worktree-failed", message: reset.stderr.trim() || "git checkout failed" });
    git(path, "clean", "-fdq");
  }
  // Gradle includes every android/feature/<name>, so a module left with only build output would break it.
  const features = join(path, "android/feature");
  if (existsSync(features)) for (const name of readdirSync(features)) if (!existsSync(join(features, name, "build.gradle.kts"))) rmSync(join(features, name), { recursive: true, force: true });
  const scaffold = run(tool("scaffold"), ["apply", "feature", CI_FEATURE, "--platform", "both", "--routes", CI_ROUTES], { cwd: path, timeoutMinutes: 5 });
  if (scaffold.status !== 0) throw new Stop("INFRA", { id: "ci-scaffold-failed", message: `rn2native scaffold apply failed: ${tail(scaffold)}` });
  return path;
};

const runCheck = (id: string, tier: Tier, root: string, worktree: () => string): Outcome => {
  const node = process.execPath;
  switch (id) {
    case "generated":
      // shared/strings is generated from the RN source too (its corrections in
      // .rn2native/strings.overrides.json), so a hand edit there fails here.
      if (!existsSync(join(root, rnAppPath(rnAppDir(join(root, ".rn2native/config.json"))), "package.json"))) return { ok: false, reason: "reference/rn is empty: git submodule update --init", log: "" };
      return runSteps([
        { cmd: node, args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script("src/generators/index.ts"), "--check", "strings"], cwd: root },
        { cmd: tool("gen"), args: ["--check", "swift", "kotlin"], cwd: root },
      ]);
    case "manifest":
      if (!existsSync(join(root, rnAppPath(rnAppDir(join(root, ".rn2native/config.json"))), "package.json"))) return { ok: false, reason: "reference/rn is empty: git submodule update --init", log: "" };
      return runSteps([{ cmd: tool("manifest"), args: ["check"], cwd: root }]);
    case "lint-swift":
    case "lint-kotlin": {
      const language = id === "lint-swift" ? "swift" : "kotlin";
      if (tier === "push") return lintStep(root, [language, "--changed"]);
      // The pr tier adds the slow tools that need a build (#11): Android Lint, SwiftLint's analyzer.
      const wt = worktree();
      const fast = lintStep(wt, [language]);
      if (!fast.ok) return fast;
      const slow = lintStep(wt, [language, "--slow"]);
      return { ...slow, log: `${fast.log}${slow.log}` };
    }
    case "ios": {
      const wt = worktree();
      return runSteps([
        ...(usesGraphql() ? [{ cmd: tool("gen"), args: ["--check", "apollo-ios"], cwd: wt }] : []),
        { cmd: "swift", args: ["test", "--package-path", "ios/Modules"], cwd: wt },
        { cmd: tool("gen"), args: ["assets", "ios", "ios/Generated"], cwd: wt },
        {
          cmd: "xcodebuild",
          args: ["-project", appIdentity().ios.project, "-scheme", appIdentity().ios.scheme, "-configuration", "Debug", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", "ios/build/ci", "CODE_SIGNING_ALLOWED=NO", "build"],
          cwd: wt,
        },
      ]);
    }
    case "android": {
      const wt = worktree();
      return runSteps([{ cmd: "./gradlew", args: ["--console=plain", "-q", "assembleDebug", "testDebugUnitTest"], cwd: join(wt, "android") }]);
    }
    default:
      return { ok: false, reason: `${CHECKS_FILE} lists "${id}", which rn2native's src/cli/ci.ts doesn't know`, log: "" };
  }
};

// --- Lock --------------------------------------------------------------------------------

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Runs `body` holding rn2native ci's lock, shared by the repo's worktrees; BLOCKED `ci-busy` while another
 * process holds it. rn2native run's cleanup takes it too, to remove .worktrees/ci (host.ts removeCi).
 */
export const withLock = <T>(root: string, body: () => T): T => {
  const path = join(recordDir(root), "lock");
  mkdirSync(join(recordDir(root)), { recursive: true });
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8"));
    if (pid && pid !== process.pid && alive(pid)) throw new Stop("BLOCKED", { id: "ci-busy", message: `rn2native ci is already running, or rn2native run is removing its worktree (pid ${pid})` });
  }
  writeFileSync(path, String(process.pid));
  try {
    return body();
  } finally {
    rmSync(path, { force: true });
  }
};

// --- Command -----------------------------------------------------------------------------

export type CiOptions = { tier: Tier; base?: string; updatePr?: boolean };

/** Runs the tier's checks in `root` (a clean checkout) and records the outcome for HEAD. */
export const ciRun = (root: string, options: CiOptions): Result => {
  if (lines(git(root, "status", "--porcelain", "--untracked-files=no")).length)
    throw new Stop("BLOCKED", { id: "dirty-tree", message: "uncommitted changes: the checks are recorded for HEAD, so commit or stash them first" });
  const commit = git(root, "rev-parse", "HEAD").stdout.trim();
  const base = options.base ? git(root, "rev-parse", "--verify", `${options.base}^{commit}`).stdout.trim() : branchBase(root);
  if (!base) throw new Stop("BLOCKED", { id: "no-base", message: options.base ? `${options.base} isn't a commit` : "no merge base with origin/main or main" });
  const branchFiles = lines(git(root, "diff", "--name-only", "--no-renames", base, commit));
  const priors: Prior[] = lines(git(root, "rev-list", `${base}..${commit}`)).flatMap((sha) => {
    const record = readRecord(root, sha);
    return record ? [{ commit: sha, record, changedSince: sha === commit ? [] : lines(git(root, "diff", "--name-only", "--no-renames", sha, commit)) }] : [];
  });
  const checks = loadChecks(root).filter((c) => c.tiers.includes(options.tier));
  const dir = join("evidence/ci", `${stamp()}-${commit.slice(0, 7)}`);
  let wt: string | null = null;
  const worktree = () => (wt ??= prepareWorktree(root, commit));

  const entries: Entry[] = withLock(root, () => {
    const out: Entry[] = [];
    let failed = false;
    for (const check of checks) {
      const head = { id: check.id, title: check.title, tier: options.tier };
      if (failed) {
        out.push({ ...head, status: "not-run", reason: "an earlier check failed" });
        continue;
      }
      const decision = decide(check, options.tier, branchFiles, priors);
      if (decision.action === "skip") {
        out.push({ ...head, status: "skipped", reason: "no relevant changes" });
        continue;
      }
      if (decision.action === "reuse") {
        process.stderr.write(`rn2native ci: ${check.id}: passed at ${short(decision.entry.at!)}, no relevant changes since\n`);
        out.push(decision.entry);
        continue;
      }
      process.stderr.write(`rn2native ci: ${check.id}: running\n`);
      const started = Date.now();
      const outcome = runCheck(check.id, options.tier, root, worktree);
      const artifact = join(dir, `${check.id}.log`);
      writeArtifact(join(root, artifact), outcome.log);
      const ms = Date.now() - started;
      process.stderr.write(`rn2native ci: ${check.id}: ${outcome.ok ? "passed" : "FAILED"} (${Math.round(ms / 1000)}s)\n`);
      out.push({ ...head, status: outcome.ok ? "passed" : "failed", at: commit, ms, artifact, ...(outcome.reason ? { reason: outcome.reason } : {}) });
      failed ||= !outcome.ok;
    }
    return out;
  });

  const record: CiRecord = { schema: "rn2native-ci/1", commit, base, tier: options.tier, at: new Date().toISOString(), checks: entries, tools: { node: process.version } };
  const recordPath = join(recordDir(root), `${commit}.json`);
  // A pr-tier pass for this commit isn't replaced by a later push-tier run.
  const existing = readRecord(root, commit);
  if (!existing || rank(existing.tier) <= rank(options.tier) || entries.some((e) => e.status === "failed")) writeArtifact(recordPath, JSON.stringify(record, null, 2));

  const failures: Failure[] = entries
    .filter((e) => e.status === "failed")
    .map((e) => ({ id: "check-failed", check: e.id, message: `${e.title}: ${e.reason ?? "failed"}`, ...(e.artifact ? { artifact: e.artifact } : {}) }));
  let prUrl: string | null = null;
  if (options.updatePr) prUrl = updatePr(root, loadChecks(root), record);
  return result("ci", failures.length ? "FAIL" : "PASS", failures, { commit, base, tier: options.tier, checks: entries, record: recordPath, pr: prUrl }, { artifacts: existsSync(join(root, dir)) ? dir : null });
};

/** Writes the checklist into the open PR for the current branch; returns its url, or null when there is none. */
const updatePr = (root: string, checks: CheckDef[], record: CiRecord): string | null => {
  const branch = git(root, "branch", "--show-current").stdout.trim();
  if (!branch || !hasRemote(root)) return null;
  const list = ghRun(["pr", "list", "--state", "open", "--head", branch, "--json", "url,body"], { cwd: root, timeoutMinutes: 2 });
  if (list.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh pr list failed: ${tail(list)}` });
  const open = (JSON.parse(list.stdout || "[]") as Array<{ url: string; body: string }>)[0];
  if (!open) return null;
  const body = withChecklist(open.body ?? "", renderChecklist(checks, record, record.commit));
  const edit = ghRun(["pr", "edit", open.url, "--body-file", "-"], { cwd: root, timeoutMinutes: 2, input: body });
  if (edit.status !== 0) throw new Stop("INFRA", { id: "gh-failed", message: `gh pr edit failed: ${tail(edit)}` });
  return open.url;
};

export const ci = (args: string[]): Result => {
  if (args[0] === "setup") return ciSetup(args.slice(1));
  const usage = "rn2native ci [--tier push|pr] [--base <rev>] [--update-pr] | ci setup [--mode local|github|both] [--dry-run]";
  const { options, flags, positional } = parseArgs(args, ["tier", "base"], ["update-pr"]);
  if (positional.length) throw new UsageError(usage);
  const tier = (options.tier ?? "pr") as Tier;
  if (!TIERS.includes(tier)) throw new UsageError(usage);
  const root = run("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd(), timeoutMinutes: 1 }).stdout.trim();
  if (!root) throw new Stop("INFRA", { id: "not-a-repo", message: "run rn2native ci inside the repository" });
  return ciRun(root, { tier, base: options.base, updatePr: flags.has("update-pr") });
};
