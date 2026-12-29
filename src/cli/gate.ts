// rn2native gate <feature> <checkpoint> <ios|android> [--through <gate>] (tooling-contract.md §3).
//
// Runs integrity → behavior → journey → review for the scope's latest `checkpoint start`, stops at
// the first gate that doesn't pass, and records each run in evidence/runs/<run-id>/gates.jsonl so
// `rn2native checkpoint commit` can tell that a full gate passed on the tree it commits.
// The visual gate runs report-only while .rn2native/visual.json says `blocking: false` (§5).
// A cycle on a tree an earlier cycle of the run already passed the behavior or journey gate on
// reuses that result instead of running it again (reusableCycle): the gate's artifacts are copied
// into the new cycle's directory, and `data.cached` names the cycle each result came from.

import { generatedDataPaths } from "../app.ts";
import { cpSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { addSwiftFeature } from "../scaffolder/scaffold.ts";
import { journeyFlows, journeyGate } from "./journey.ts";
import { withRepoLock } from "./repolock.ts";
import { visualGate } from "./visual.ts";
import { fileHash, type Lock, planChecked, planPath, readLock, scopeKey, sha256, type TestLock } from "./lock.ts";
import { parseKotlinCompile, parseSwiftCompile } from "./parse.ts";
import { type Platform, featurePaths } from "./paths.ts";
import { checkpointsOf, grantedWrites, isRepair, otherFeatureSource } from "./plan.ts";
import { type Failure, type Result, type Status, Stop, UsageError, result } from "./result.ts";
import { reviewGate } from "./review.ts";
import { runBehaviorTests } from "./tests.ts";
import { ROOT, branchBase, config, parseArgs, platformArg, recordProgress, run, writeArtifact } from "./util.ts";
import { featureRoot, mainRoot, resolveFeature } from "./worktree.ts";
import { tool, toolVersion } from "../home.ts";

export const GATES = ["integrity", "behavior", "journey", "visual", "review"] as const;
export type Gate = (typeof GATES)[number];
/** Gates not run. `visual` runs report-only while .rn2native/visual.json says `blocking: false` (§5). */
const PILOT_SKIPS: Gate[] = [];

/**
 * A run's record (evidence/runs/<run-id>/run.json). `checkpoint start` records the full scope and
 * device; plan, tests and scaffold runs record what they have, so `rn2native escalate` works from them.
 */
export type RunKind = "checkpoint" | "plan" | "tests" | "scaffold";
export type RunRecord = { run_id: string; kind?: RunKind; feature: string; checkpoint: string; platform: Platform; device: string; write: string[]; read: string[]; started_at: string };

/** Records a plan, tests or scaffold run so it can be escalated. */
export const recordRun = (root: string, runId: string, kind: RunKind, fields: { feature: string; checkpoint?: string; platform?: string }) =>
  writeArtifact(
    join(root, "evidence/runs", runId, "run.json"),
    JSON.stringify({ run_id: runId, kind, checkpoint: null, platform: null, device: null, ...fields, started_at: new Date().toISOString() }, null, 2),
  );

export type GateScope = { feature: string; checkpoint: string; platform: Platform; root: string; run: RunRecord; dir: string };
export type GateOutcome = { status: Status; failures: Failure[]; data?: Record<string, unknown> };

const git = (root: string, ...args: string[]) => run("git", args, { cwd: root, timeoutMinutes: 2 });

/** The scope's latest `checkpoint start`, or null. */
export const latestRun = (root: string, feature: string, checkpoint: string, platform: string): RunRecord | null => {
  const dir = join(root, "evidence/runs");
  if (!existsSync(dir)) return null;
  const runs = readdirSync(dir)
    .map((name) => join(dir, name, "run.json"))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")) as RunRecord)
    .filter((r) => (r.kind ?? "checkpoint") === "checkpoint" && r.feature === feature && r.checkpoint === checkpoint && r.platform === platform)
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
  return runs.at(-1) ?? null;
};

/** A run id's record and the checkout it lives in: the main checkout or a feature worktree. */
export const findRun = (runId: string): { root: string; run: RunRecord } => {
  if (!/^[\w.-]+$/.test(runId)) throw new UsageError(`"${runId}" isn't a run id`);
  const main = mainRoot();
  const worktrees = existsSync(join(main, ".worktrees")) ? readdirSync(join(main, ".worktrees")).map((name) => join(main, ".worktrees", name)) : [];
  for (const root of [main, ...worktrees]) {
    const path = join(root, "evidence/runs", runId, "run.json");
    if (existsSync(path)) return { root, run: JSON.parse(readFileSync(path, "utf8")) };
  }
  throw new Stop("BLOCKED", { id: "run-unknown", message: `no run ${runId}: it comes from rn2native checkpoint start` });
};

/** What a platform's gate result covers: its own code, the shared data and the plans. */
export const scopePaths = (platform: string) => [`${platform}/`, "shared/", "plans/"];

/**
 * A hash of `paths` in the working tree: their committed trees, the uncommitted diff and
 * untracked files. A gate result is only good for the tree it ran on. Both platforms share the
 * worktree, so each platform's result covers only its own paths.
 */
export const treeState = (root: string, paths: string[]): string => {
  const head = paths.map((path) => git(root, "rev-parse", `HEAD:${path.replace(/\/$/, "")}`).stdout.trim()).join(",");
  const diff = run("git", ["diff", "HEAD", "--binary", "--", ...paths], { cwd: root, timeoutMinutes: 2 }).stdout;
  const untracked = git(root, "ls-files", "--others", "--exclude-standard", "--", ...paths)
    .stdout.split("\n")
    .filter(Boolean)
    .sort()
    .map((path) => `${path}:${existsSync(join(root, path)) ? fileHash(join(root, path)) : "gone"}`);
  return sha256([head, diff, ...untracked].join("\n"));
};

// --- integrity ----------------------------------------------------------------------------

/** Paths no implementer may change (tooling-contract.md §7), generated files included. */
export const PROTECTED: RegExp[] = [
  /^reference\/rn(\/|$)/,
  /^\.rn2native\//,
  /^\.agents\//,
  /^docs\/parity-manifest\.yaml$/,
  /^plans\/[^/]+\.lock$/,
  /^plans\/[^/]+\.decisions$/,
  /^plans\/[^/]+\.choices$/,
  /^\.github\//,
  /^\.githooks\//,
  /^\.editorconfig$/,
  /^\.swift-format$/,
  /^\.swiftlint(-analyze)?\.yml$/,
  /^android\/lint\.xml$/,
  /^mise\.toml$/,
  /^ios\/Config\/App\.xcconfig$/,
  /^ios\/Modules\/Package\.swift$/,
  /^android\/build\.gradle\.kts$/,
  /(^|\/)ArchitectureTest\.kt$/,
  /^docs\/architecture-(ios|android)\.md$/,
  // Generated from shared/ (rn2native gen): change the source and regenerate.
  /^ios\/Modules\/Sources\/[^/]+\/Generated\//,
  /^ios\/Generated(\/|\.stamp$)/,
  /^android\/.*\/generated\//,
];

/** Another feature's module, tests or snapshots (each feature changes only its own). */
export const otherFeature = (path: string, feature: string): boolean => {
  const own = { ios: featurePaths(feature, "ios").names.__Name__, android: featurePaths(feature, "android").names.__module__ };
  const ios = path.match(/^ios\/Modules\/(?:Sources\/Features\/([^/]+)\/|Tests\/Features\/([^/]+?)(?:Tests|Snapshots)\/)/);
  if (ios) return (ios[1] ?? ios[2]) !== own.ios;
  const android = path.match(/^android\/feature\/([^/]+)\//);
  return !!android && android[1] !== own.android;
};

/** Files changed on the branch since it left main, committed or not, untracked included. */
export const changedSinceMain = (root: string): string[] => {
  const base = branchBase(root);
  const tracked = git(root, "diff", "--name-only", base).stdout.split("\n");
  const untracked = git(root, "ls-files", "--others", "--exclude-standard").stdout.split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
};

/**
 * Protected paths the branch changed: another feature's files, unless the plan's `writes` lines
 * grant them (that feature's main sources only), and protected paths. The feature's own lock may change only in `rn2native plan check`,
 * `rn2native tests lock` and `rn2native tests relock` commits (their trailers), the manifest only in `rn2native pr open` commits, and
 * Package.swift only by scaffolding this feature.
 */
export const protectedChanges = (root: string, feature: string, changed: string[]): Failure[] => {
  const failures: Failure[] = [];
  const base = branchBase(root);
  const uncommitted = new Set(
    git(root, "status", "--porcelain=v1", "-uall")
      .stdout.split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3).replace(/^.* -> /, "")),
  );
  const lock = `plans/${feature}.lock`;
  const granted = grantedWrites(root, feature);
  for (const path of changed) {
    // Another feature's main source that the plan's `writes` lines grant (plan check vets them).
    if (granted.has(path) && otherFeatureSource(path, feature)) continue;
    if (otherFeature(path, feature)) {
      failures.push({ id: "protected-path", message: `${path} belongs to another feature`, file: path });
      continue;
    }
    if (![...PROTECTED, ...generatedDataPaths()].some((pattern) => pattern.test(path))) continue;
    if (path === lock && !uncommitted.has(path) && onlyMmCommits(root, base, lock, /^Port-(Plan|Tests|Tests-Relock): /m)) continue;
    // The owner's bug decisions (#38): only `rn2native decision approve` commits.
    if (path === `plans/${feature}.decisions` && !uncommitted.has(path) && onlyMmCommits(root, base, path, /^Port-Decision: /m)) continue;
    // The panel's choices (panel.ts): only `rn2native run`'s Port-Choice commits.
    if (path === `plans/${feature}.choices` && !uncommitted.has(path) && onlyMmCommits(root, base, path, /^Port-Choice: /m)) continue;
    // `rn2native pr open` records the feature's acceptance in the manifest (§8).
    if (path === "docs/parity-manifest.yaml" && !uncommitted.has(path) && onlyMmCommits(root, base, path, /^Port-PR: /m)) continue;
    if (path === "ios/Modules/Package.swift" && scaffoldedOnly(root, base, feature)) continue;
    failures.push({ id: "protected-path", message: `${path} is protected (tooling-contract.md §7): escalate protected-change instead`, file: path });
  }
  return failures;
};

/**
 * The branch's commits (merges aside) with no `Port-` trailer: work committed outside `rn2native`, which
 * AGENTS.md rules out on a feature branch. Reported for the owner, not failed: a hand merge of main
 * or an owner's fix can be fine, and the owner judges it in the PR.
 */
export const commitsOutsideMm = (root: string): Array<{ sha: string; subject: string }> =>
  git(root, "log", "--no-merges", "--format=%h%x00%s%x00%B%x01", `${branchBase(root)}..HEAD`)
    .stdout.split("\x01")
    .map((entry) => entry.trim().split("\x00"))
    .filter(([sha, , body]) => sha && !/^Port-[A-Za-z-]+: /m.test(body ?? ""))
    .map(([sha, subject]) => ({ sha, subject }));

/**
 * Every commit since `base` that touched `path` carries a trailer `rn2native` writes. Merges are left out,
 * as in commitsOutsideMm: `rn2native feature sync` brings main's own changes to the path through a merge
 * with no trailer (a manifest that main's PRs accepted features into).
 */
const onlyMmCommits = (root: string, base: string, path: string, trailer: RegExp) =>
  git(root, "log", "--no-merges", "--format=%H%x00%B%x01", `${base}..HEAD`, "--", path)
    .stdout.split("\x01")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .every((entry) => trailer.test(entry.split("\x00")[1] ?? ""));

const scaffoldedOnly = (root: string, base: string, feature: string) => {
  const before = git(root, "show", `${base}:ios/Modules/Package.swift`).stdout;
  const now = existsSync(join(root, "ios/Modules/Package.swift")) ? readFileSync(join(root, "ios/Modules/Package.swift"), "utf8") : "";
  return !!before && now === addSwiftFeature(before, featurePaths(feature, "ios").names.__Name__);
};

/**
 * The hash each locked test file must have. A feature's checkpoints share test files (one model
 * test file per platform), so a later checkpoint's `tests lock` records a file again with its new
 * hash; the latest lock or relock that lists a file is the one it must match.
 */
export const lockedHashes = (lock: Lock): Map<string, { key: string; hash: string }> => {
  const lockedAt = (t: TestLock) => [t.locked_at, ...(t.relocks ?? []).map((r) => r.at)].sort().at(-1) ?? "";
  const byTime = Object.entries(lock.tests).sort(([, a], [, b]) => lockedAt(a).localeCompare(lockedAt(b)));
  const hashes = new Map<string, { key: string; hash: string }>();
  for (const [key, locked] of byTime) for (const [file, hash] of Object.entries(locked.files)) hashes.set(file, { key, hash });
  return hashes;
};

/**
 * Every locked test file still has the hash its latest lock recorded. In a lane of `rn2native run --parallel`
 * (RN2NATIVE_LANE), the other platform's locked files are that lane's: its tests agent may be adding a later
 * checkpoint's tests to them right now, and its own gate checks them.
 */
export const lockedTestChanges = (root: string, feature: string, lane = process.env.RN2NATIVE_LANE): Failure[] =>
  [...lockedHashes(readLock(root, feature))].flatMap(([file, { key, hash }]) => {
    if (lane && file.startsWith(`${lane === "ios" ? "android" : "ios"}/`)) return [];
    if (!existsSync(join(root, file))) return [{ id: "test-lock", message: `${file} (locked for ${key}) is gone`, file }];
    return fileHash(join(root, file)) === hash ? [] : [{ id: "test-lock", message: `${file} changed after it was locked for ${key}: escalate protected-change`, file }];
  });

/** Builds the feature package with its tests (no device). */
const buildFeature = (scope: GateScope): Failure[] => {
  const paths = featurePaths(scope.feature, scope.platform);
  const save = (name: string, step: { stdout: string; stderr: string }) => {
    const path = join(scope.dir, name);
    writeArtifact(join(scope.root, path), `${step.stdout}\n--- stderr ---\n${step.stderr}`);
    return path;
  };
  if (scope.platform === "ios") {
    const step = run("swift", ["build", "--package-path", "ios/Modules", "--build-tests"], { cwd: scope.root });
    const log = save("ios-build.log", step);
    if (step.status === 0) return [];
    const found = parseSwiftCompile(`${step.stdout}\n${step.stderr}`);
    return (found.length ? found : [{ id: "build-failed", message: step.timedOut ? "swift build timed out" : "swift build failed; see the log" }]).map((f) => ({ ...f, artifact: log }));
  }
  const step = run("./gradlew", ["--console=plain", "-q", `:feature:${paths.names.__module__}:compileDebugUnitTestKotlin`], { cwd: join(scope.root, "android") });
  const log = save("android-build.log", step);
  if (step.status === 0) return [];
  const found = parseKotlinCompile(`${step.stdout}\n${step.stderr}`);
  return (found.length ? found : [{ id: "build-failed", message: step.timedOut ? "gradle timed out" : "gradle failed; see the log" }]).map((f) => ({ ...f, artifact: log }));
};

/** rn2native lint --changed (#10): its findings are the gate's `lint` failures. */
const lint = (scope: GateScope): GateOutcome => {
  const step = run(tool("lint"), ["--changed"], { cwd: scope.root });
  const log = join(scope.dir, "lint.json");
  writeArtifact(join(scope.root, log), step.stdout);
  let parsed: { status: Status; failures: Failure[] } | null = null;
  try {
    parsed = JSON.parse(step.stdout);
  } catch {
    parsed = null;
  }
  if (!parsed) return { status: "INFRA", failures: [{ id: "lint-failed", message: `rn2native lint printed no result: ${step.stderr.trim().split("\n").pop() ?? ""}`, artifact: log }] };
  // A missing lint tool is the toolchain's problem (BLOCKED from rn2native lint).
  if (parsed.status === "BLOCKED" || parsed.status === "INFRA") return { status: "INFRA", failures: parsed.failures.map((f) => ({ ...f, artifact: log })) };
  return { status: parsed.status === "PASS" ? "PASS" : "FAIL", failures: parsed.failures.map((f) => ({ ...f, id: "lint", artifact: log })) };
};

export const integrityGate = (scope: GateScope): GateOutcome => {
  // The checkout is read under the repo lock: the other lane of `rn2native run --parallel` writes the lock,
  // the plan and the decisions and choices files and commits them under it, so this never sees one
  // written but not yet committed (#342).
  const failures: Failure[] = withRepoLock(scope.root, () => {
    const found: Failure[] = [];
    if (!planChecked(scope.root, scope.feature))
      found.push({ id: "plan-hash", message: `${planPath(scope.feature)} changed since rn2native plan check recorded its hash`, file: planPath(scope.feature) });
    found.push(...lockedTestChanges(scope.root, scope.feature));
    const current = checkpointsOf(scope.root, scope.feature).find((c) => c.name === scope.checkpoint);
    if (current && !isRepair(current) && !readLock(scope.root, scope.feature).tests[scopeKey(scope.checkpoint, scope.platform)])
      found.push({ id: "test-lock", message: `tests for ${scope.checkpoint} on ${scope.platform} aren't locked` });
    found.push(...protectedChanges(scope.root, scope.feature, changedSinceMain(scope.root)));
    return found;
  });
  const linted = lint(scope);
  if (linted.status === "INFRA") return linted;
  failures.push(...linted.failures);
  failures.push(...buildFeature(scope));
  // Record the rn2native this gate ran with.
  const tooling = toolVersion();
  return { status: failures.length ? "FAIL" : "PASS", failures, data: { tooling_sha: tooling, commits_outside_mm: commitsOutsideMm(scope.root) } };
};

// --- behavior -----------------------------------------------------------------------------

/** Locked tests of this checkpoint and the ones before it (later checkpoints' tests still fail). */
export const requiredTests = (root: string, feature: string, checkpoint: string, platform: string): string[] => {
  const order = checkpointsOf(root, feature).map((cp) => cp.name);
  const upTo = order.slice(0, order.indexOf(checkpoint) + 1);
  const lock = readLock(root, feature);
  return upTo.flatMap((cp) => lock.tests[scopeKey(cp, platform)]?.tests ?? []);
};

export const behaviorGate = (scope: GateScope): GateOutcome => {
  const tests = runBehaviorTests(scope, scope.dir);
  if (tests.compile.length) return { status: "FAIL", failures: tests.compile };
  const required = requiredTests(scope.root, scope.feature, scope.checkpoint, scope.platform);
  const outcome = (name: string) => tests.outcomes.find((o) => o.name === name);
  const failures: Failure[] = [];
  for (const name of required) {
    const found = outcome(name);
    if (!found) failures.push({ id: "test-failed", message: `${name} didn't run`, artifact: tests.log });
    else if (!found.passed) {
      const detail = tests.failures.find((f) => f.test === name || f.message.startsWith(`${name}:`) || f.message.startsWith(`${name}(`));
      failures.push(detail ? { ...detail, id: "test-failed", artifact: detail.artifact ?? tests.log } : { id: "test-failed", message: `${name} failed`, artifact: tests.log });
    }
  }
  // Tests outside the lock (the scaffold's, or ones the implementer added) must pass too.
  const lockedLater = Object.values(readLock(scope.root, scope.feature).tests).flatMap((t) => t.tests);
  for (const o of tests.outcomes.filter((o) => !o.passed && !required.includes(o.name) && !lockedLater.includes(o.name)))
    failures.push({ id: "test-failed", message: `${o.name} failed`, artifact: tests.log });
  return { status: failures.length ? "FAIL" : "PASS", failures, data: { tests_run: tests.outcomes.length, required: required.length } };
};

// --- Command ------------------------------------------------------------------------------

type GateRecord = {
  cycle: number;
  through: Gate;
  status: Status;
  gate: Gate;
  failures_total: number;
  tree: string;
  at: string;
  /** The tooling the gates ran with (rn2native's own checkout), so a tooling change runs them again. */
  tooling?: string;
  /** What the journey compared against besides the tree (journeyKey). */
  journey_key?: string;
  /** Gates this cycle reused from an earlier one: gate → that cycle. */
  cached?: Partial<Record<Gate, number>>;
};

/** Gates whose result a later cycle on the same tree reuses: the slow ones that only read the tree. */
export const CACHEABLE: Gate[] = ["behavior", "journey"];

/** The gates a cycle passed: every gate before the one it stopped at, and that one too when it passed. */
export const passedGates = (record: Pick<GateRecord, "gate" | "status">): Gate[] =>
  GATES.slice(0, GATES.indexOf(record.gate) + (record.status === "PASS" ? 1 : 0));

/**
 * The latest earlier cycle whose result for `gate` this cycle can reuse: it passed the gate on the
 * same tree, with the same tooling and, for the journey, the same RN captures and manifest
 * (journeyKey). Null when the gate has to run.
 */
export const reusableCycle = (history: GateRecord[], gate: Gate, current: { tree: string; tooling: string; journeyKey: string | null }): number | null => {
  if (!CACHEABLE.includes(gate)) return null;
  for (const record of [...history].reverse()) {
    if (record.tree !== current.tree || record.tooling !== current.tooling) continue;
    if (gate === "journey" && (current.journeyKey === null || record.journey_key !== current.journeyKey)) continue;
    if (passedGates(record).includes(gate)) return record.cycle;
  }
  return null;
};

/**
 * What a journey result depends on outside the scope's tree: each flow's RN capture (retaken
 * between cycles when a capture is redone) and how it's compared, and the manifest, which says
 * which screens are unported and which manifest flows the checkpoint completes.
 */
export const journeyKey = (scope: Pick<GateScope, "root" | "feature" | "checkpoint" | "platform">): string => {
  const flows = journeyFlows(scope).map((flow) => {
    const capture = join(flow.reference, "run.json");
    return `${flow.id}:${flow.scope}:${existsSync(capture) ? `${fileHash(capture)}@${statSync(capture).mtimeMs}` : "none"}`;
  });
  const manifest = join(scope.root, "docs/parity-manifest.yaml");
  return sha256([...flows, existsSync(manifest) ? fileHash(manifest) : "none"].join("\n"));
};

/** The rn2native the gates run with. */
const gateTooling = (): string => toolVersion();

/**
 * Reuses cycle `from`'s result for `name`: its artifacts are copied into this cycle's directory
 * (the visual and review gates read the journey's screens from there) and its data is returned with
 * the paths moved to this cycle.
 */
export const reuseGate = (scope: GateScope, name: Gate, from: number): GateOutcome => {
  const previous = join(scope.root, "evidence/runs", scope.run.run_id, `gate-${from}`);
  const here = join(scope.root, scope.dir);
  if (name === "journey" && existsSync(join(previous, "journey"))) cpSync(join(previous, "journey"), join(here, "journey"), { recursive: true });
  if (name === "behavior")
    for (const file of existsSync(previous) ? readdirSync(previous) : [])
      if (/-test\.log$/.test(file)) cpSync(join(previous, file), join(here, file));
  const resultPath = join(previous, "result.json");
  const data = existsSync(resultPath) ? ((JSON.parse(readFileSync(resultPath, "utf8")) as { data?: Record<string, unknown> }).data ?? {}) : {};
  const keys = name === "journey" ? ["journey"] : ["tests_run", "required"];
  const moved = JSON.parse(JSON.stringify(Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]))).split(`/gate-${from}/`).join(`/gate-${scope.dir.split("gate-").pop()}/`));
  return { status: "PASS", failures: [], data: moved };
};

export const gateHistory = (root: string, runId: string): GateRecord[] => {
  const path = join(root, "evidence/runs", runId, "gates.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
};

/** Lower is better: a later gate first, then fewer failures (for no_progress). */
/**
 * What one gate failure is about, for telling progress from a stall: the gate, the failure's id, and
 * what it names (the test, the rule, the file). A different test failing is a new failure.
 */
export const failureKey = (gate: string, failure: Failure & { test?: string; rule?: string; file?: string }) =>
  [gate, failure.id, failure.test ?? failure.rule ?? "", failure.test ? "" : (failure.file ?? "")].join(":");

export const progressScore = (gate: Gate, failuresTotal: number) => (GATES.length - GATES.indexOf(gate)) * 1000 + Math.min(failuresTotal, 999);

// Built on use, not at load: tests.ts and gate.ts import each other through journey.ts.
const runners = (): Partial<Record<Gate, (scope: GateScope) => GateOutcome>> => ({
  integrity: integrityGate,
  behavior: behaviorGate,
  journey: journeyGate,
  visual: visualGate,
  review: reviewGate,
});

export const gate = (args: string[]): Result => {
  const usage = `rn2native gate <feature> <checkpoint> <ios|android> [--through ${GATES.join("|")}]`;
  const { options, positional } = parseArgs(args, ["through"]);
  if (positional.length !== 3) throw new UsageError(usage);
  const [named, checkpoint, platformName] = positional;
  const feature = resolveFeature(named);
  const [platform] = platformArg(platformName);
  const through = (options.through ?? "review") as Gate;
  if (!GATES.includes(through)) throw new UsageError(usage);
  const root = featureRoot(feature);
  if (!existsSync(join(root, planPath(feature)))) throw new Stop("BLOCKED", { id: "plan-unchecked", message: `${planPath(feature)} doesn't exist: follow port-plan first` });
  if (!checkpointsOf(root, feature).some((cp) => cp.name === checkpoint))
    throw new Stop("BLOCKED", { id: "checkpoint-unknown", message: `${checkpoint} isn't a checkpoint in ${planPath(feature)}` });
  const started = latestRun(root, feature, checkpoint, platform);
  if (!started) throw new Stop("BLOCKED", { id: "checkpoint-unstarted", message: `run rn2native checkpoint start ${feature} ${checkpoint} ${platform} --device <id> first` });

  const history = gateHistory(root, started.run_id);
  const cycle = history.length + 1;
  const dir = join("evidence/runs", started.run_id, `gate-${cycle}`);
  const scope: GateScope = { feature, checkpoint, platform, root, run: started, dir };
  const tree = treeState(root, scopePaths(platform));

  const tooling = gateTooling();
  const key = GATES.indexOf(through) >= GATES.indexOf("journey") ? journeyKey(scope) : null;
  const cached: Partial<Record<Gate, number>> = {};
  const durations: Record<string, number> = {};
  const statuses: Record<string, Status | "SKIPPED"> = {};
  const skipped: string[] = [];
  const data: Record<string, unknown> = {};
  let last: Gate = "integrity";
  let outcome: GateOutcome = { status: "PASS", failures: [] };
  for (const name of GATES.slice(0, GATES.indexOf(through) + 1)) {
    last = name;
    if (PILOT_SKIPS.includes(name)) {
      statuses[name] = "SKIPPED";
      skipped.push(name);
      continue;
    }
    const began = Date.now();
    const from = reusableCycle(history, name, { tree, tooling, journeyKey: key });
    try {
      if (from !== null) cached[name] = from;
      outcome = from !== null ? reuseGate(scope, name, from) : runners()[name]!(scope);
    } catch (error) {
      // A refusal inside a gate (device-locked, unknown-app) is that gate's result.
      if (!(error instanceof Stop)) throw error;
      outcome = { status: error.status, failures: [error.failure] };
    }
    durations[name] = Math.round((Date.now() - began) / 1000);
    statuses[name] = outcome.status;
    Object.assign(data, outcome.data ?? {});
    if (outcome.status !== "PASS") break;
  }
  const passed = outcome.status === "PASS";
  const noProgress = outcome.status === "FAIL" ? recordProgress(`gate-${feature}-${checkpoint}-${platform}`, progressScore(last, outcome.failures.length), false, outcome.failures.map((f) => failureKey(last, f))) : false;
  if (passed && through === "review") recordProgress(`gate-${feature}-${checkpoint}-${platform}`, 0, true);
  const record: GateRecord = {
    cycle,
    through,
    status: outcome.status,
    gate: last,
    failures_total: outcome.failures.length,
    tree,
    at: new Date().toISOString(),
    tooling,
    ...(key ? { journey_key: key } : {}),
    ...(Object.keys(cached).length ? { cached } : {}),
  };
  const historyPath = join(root, "evidence/runs", started.run_id, "gates.jsonl");
  writeArtifact(historyPath, `${[...history, record].map((r) => JSON.stringify(r)).join("\n")}\n`);
  const output = result(
    "gate",
    outcome.status,
    outcome.failures,
    { ...data, through, gates: statuses, skipped, cached, durations, no_progress: noProgress, repair_cycle: cycle, no_progress_cycles: config().no_progress_cycles },
    { artifacts: dir, run_id: started.run_id, gate: last },
  );
  writeArtifact(join(root, dir, "result.json"), JSON.stringify(output, null, 2));
  return output;
};
