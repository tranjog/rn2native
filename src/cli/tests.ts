// rn2native tests start|check|lock <feature> <checkpoint> <platform> (tooling-contract.md §2).
//
// start: what the test writer reads and may write, and the test names already there (the baseline).
// check: the tests compile; every new test fails on the stub (the module before this checkpoint);
//        tests that were there before still pass (except ones locked for a later checkpoint); nothing outside write[] changed; the checkpoint
//        flow selects by test ID and screenshots each capture point. Then the test review
//        (testreview.ts): first-round findings fail the check; later ones are accepted.
// lock:  after a passing, reviewed check, records each test file's sha256 in plans/<feature>.lock
//        (with any accepted review findings) and commits.
// relock (the owner's, at a TTY): records the locked files' new hashes after the owner changed
//        them, with the reason, once they lint clean; commits.
//
// check also lints the test files (rn2native lint), so a lint error is never locked in.

import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { findFeature, liveStates, loadManifest } from "./manifest.ts";
import { unknownCommands } from "../parity/maestro-commands.ts";
import { flowEmpties, flowFails, flowHolds } from "../parity/segment.ts";
import { fileHash, planChecked, planPath, readLock, scopeKey, sha256, writeLock } from "./lock.ts";
import {
  type Outcome,
  declaredTests,
  junitOutcomes,
  parseJUnitXml,
  parseKotlinCompile,
  parseSwiftCompile,
  parseSwiftTesting,
  parseXCTest,
  swiftTestingOutcomes,
  xctestOutcomes,
} from "./parse.ts";
import { type Platform, featurePaths, requireModule } from "./paths.ts";
import { appliesTo, checkpointsOf, commitPaths, coveredBy, refsOf } from "./plan.ts";
import { accountSecrets, findSecrets } from "./account.ts";
import { HANDOFF_ENV } from "./handoff.ts";
import { withRepoLock } from "./repolock.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { CONFIG_DEFAULTS, config, parseArgs, platformArg, recordProgress, run, stamp, writeArtifact } from "./util.ts";
import { failureKey, recordRun } from "./gate.ts";
import { type ReviewState, reviewHash, reviewRound, reviewTests } from "./testreview.ts";
import { featureRoot, resolveFeature } from "./worktree.ts";
import { startsSignedOut } from "./flow.ts";
import { referenceDir } from "./journey.ts";
import { capturedCurrent } from "./reference.ts";
import { captureReference, referenceDevice } from "./rnref.ts";
import { tool } from "../home.ts";

export type Scope = { feature: string; checkpoint: string; platform: Platform; root: string; named?: string };

/** `<feature> <checkpoint> <platform>`, resolved to the feature's worktree, with its checks. */
export const parseScope = (args: string[], usage: string): Scope => {
  const { positional } = parseArgs(args, []);
  if (positional.length !== 3) throw new UsageError(usage);
  const [named, checkpoint, platformName] = positional;
  const [platform] = platformArg(platformName);
  const feature = resolveFeature(named);
  const root = featureRoot(feature);
  if (!planChecked(root, feature)) throw new Stop("BLOCKED", { id: "plan-unchecked", message: `${planPath(feature)} changed or was never checked: rn2native plan check ${feature}` });
  if (!checkpointsOf(root, feature).some((cp) => cp.name === checkpoint))
    throw new Stop("BLOCKED", { id: "checkpoint-unknown", message: `${checkpoint} isn't a checkpoint in ${planPath(feature)}` });
  return { feature, checkpoint, platform, root, ...(named !== feature ? { named } : {}) };
};

export const flowPath = (feature: string, checkpoint: string) => `shared/e2e/checkpoints/${feature}/${checkpoint}.yaml`;

/**
 * Whether this scope writes the checkpoint's shared files (its flow, shared fixtures). In the Android
 * lane of `rn2native run --parallel` (RN2NATIVE_LANE), a checkpoint iOS also runs leaves them to the iOS lane, whose
 * tests start at the same time: the Android tests agent writes only its own tests, beside it.
 */
export const ownsShared = (scope: Scope, lane = process.env.RN2NATIVE_LANE, applies = (p: Platform) => appliesTo(checkpointOf(scope), p)): boolean =>
  !(lane === "android" && scope.platform === "android" && applies("ios"));

/** What the test writer may change for this scope. */
export const testWritePaths = (scope: Scope, flowLocked: boolean, owns = ownsShared(scope)) => {
  const paths = featurePaths(scope.feature, scope.platform);
  if (!owns) return [paths.tests, paths.interface];
  // shared/e2e/fixtures/: a state no existing fixture builds (signed in with no progress document)
  // needs a new one for its flow's `# fixture:` (#116).
  return [paths.tests, paths.interface, ...(flowLocked ? [] : [flowPath(scope.feature, scope.checkpoint)]), "shared/fixtures/", "shared/e2e/fixtures/"];
};

/**
 * A changed file that is the other lane's work in progress (RN2NATIVE_LANE): under the other platform's
 * directory, or under shared/ when the other lane writes the checkpoint's shared files.
 */
export const otherLanes = (path: string, platform: string, owns: boolean, lane = process.env.RN2NATIVE_LANE): boolean =>
  !!lane && (path.startsWith(`${platform === "ios" ? "android" : "ios"}/`) || (!owns && path.startsWith("shared/")));

const stateFile = (scope: Scope) => join(scope.root, "evidence/.rn2native/scopes", `${scope.feature}__${scope.checkpoint}__${scope.platform}.json`);
type ScopeState = {
  baseline: string[];
  checked?: Record<string, string>;
  review?: ReviewState;
  /** `tests lock` passed while the other lane's flow was unlocked: the lane locks it once that is. */
  deferred?: boolean;
};
const readState = (scope: Scope): ScopeState | null => (existsSync(stateFile(scope)) ? JSON.parse(readFileSync(stateFile(scope), "utf8")) : null);
const writeState = (scope: Scope, state: ScopeState) => writeArtifact(stateFile(scope), JSON.stringify(state, null, 2));

const listFiles = (root: string, dir: string): string[] => {
  const full = join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(root, path)).isDirectory() ? listFiles(root, path) : [path];
  });
};

const testFiles = (scope: Scope) =>
  listFiles(scope.root, featurePaths(scope.feature, scope.platform).tests).filter((f) => /\.(swift|kt)$/.test(f) && !/Snapshot/.test(f));

/** Test names declared in the scope's test sources. */
export const declaredIn = (scope: Scope) => testFiles(scope).flatMap((file) => declaredTests(readFileSync(join(scope.root, file), "utf8")));

/** The tests locked for checkpoints after this one in plan order, on this platform. */
const lockedLater = (scope: Scope): string[] => {
  const order = checkpointsOf(scope.root, scope.feature).map((cp) => cp.name);
  const lock = readLock(scope.root, scope.feature);
  return order.slice(order.indexOf(scope.checkpoint) + 1).flatMap((cp) => lock.tests[scopeKey(cp, scope.platform)]?.tests ?? []);
};

const checkpointOf = (scope: Scope) => checkpointsOf(scope.root, scope.feature).find((cp) => cp.name === scope.checkpoint)!;

// --- start --------------------------------------------------------------------------------

export const testsStart = (args: string[]): Result => {
  const scope = parseScope(args, "rn2native tests start <feature> <checkpoint> <ios|android>");
  const lock = readLock(scope.root, scope.feature);
  if (lock.tests[scopeKey(scope.checkpoint, scope.platform)])
    throw new Stop("BLOCKED", { id: "tests-locked", message: `tests for ${scope.checkpoint} on ${scope.platform} are locked; changing them needs the owner (rn2native tests relock)` });
  const paths = requireModule(scope.root, scope.feature, scope.platform);
  const flow = flowPath(scope.feature, scope.checkpoint);
  const flowLocked = Object.values(lock.tests).some((t) => t.flow === flow);
  const cp = checkpointOf(scope);
  const manifest = loadManifest(scope.root);
  const feature = findFeature(manifest, scope.feature);
  const states = cp.lines.flatMap((l) => (l.kind === "state" ? [l.state] : []));
  const refs = refsOf(cp);
  const entries = liveStates(manifest, feature)
    .filter((s) => states.includes(s.id) && s.entry)
    .map((s) => s.entry!);
  writeState(scope, { baseline: declaredIn(scope) });
  const id = `${scope.feature}-${scope.checkpoint}-${scope.platform}-tests-${stamp()}`;
  recordRun(scope.root, id, "tests", { feature: scope.feature, checkpoint: scope.checkpoint, platform: scope.platform });
  return result(
    "tests start",
    "PASS",
    [],
    {
      // No separate test-writer view in the pilot (tooling-contract.md §7): the feature's worktree.
      view: scope.root,
      read: unique([planPath(scope.feature), ...refs, ...feature.rn_sources, paths.interface, paths.tests, ...entries, "shared/fixtures/", "shared/e2e/fixtures/", "shared/test-ids/test-ids.json", "shared/test-ids/native-test-ids.json", "AGENTS.md", `${scope.platform}/AGENTS.md`]),
      write: testWritePaths(scope, flowLocked),
      flow,
      flow_locked: flowLocked,
      // The iOS lane writes the flow and shared fixtures right now: write neither (port-tests).
      ...(ownsShared(scope) ? {} : { flow_pending: !flowLocked, flow_owner: "ios" }),
      capture_points: states,
      // The name typed lacked its area: the rest of the steps take `feature`.
      ...(scope.named ? { feature: scope.feature, feature_typed: scope.named } : {}),
    },
    { run_id: id },
  );
};

const unique = (items: string[]) => [...new Set(items)];

// --- check --------------------------------------------------------------------------------

/** Changed files (uncommitted, including untracked) outside `allowed` prefixes. */
export const outsideWrite = (changed: string[], allowed: string[]) =>
  changed.filter((path) => !allowed.some((prefix) => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix)));

const changedFiles = (root: string) =>
  run("git", ["status", "--porcelain=v1", "-uall"], { cwd: root, timeoutMinutes: 2 })
    .stdout.split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^.* -> /, ""));

/**
 * A checkpoint flow selects by test ID only and screenshots each capture point. A short-lived
 * capture point (`held`: its manifest `hold` operations) needs the flow to hold them (`# hold:`),
 * or its screenshot shows whatever the network timing left on screen (#42). An empty-state capture
 * point (`emptied`: its manifest `empty` operations) needs the flow to empty them (`# empty:`), or
 * it shows whatever the server holds for the clock's date. An error-state capture point (`failed`:
 * its manifest `fail` operations) needs the flow to fail them (`# fail:`), or the server answers
 * them and the app never takes its error path. Every command must be one Maestro has (`flow-command`):
 * Maestro refuses the whole flow over one it doesn't know, before any step runs.
 */
/** Starts signed out through the app's own sign-out, keeping the app's data and the runner's mocks. */
export const SIGN_OUT_SUBFLOW = "shared/e2e/subflows/start-signed-out.yaml";

const SELECTOR = /^\s*(id|text|below|above|leftOf|rightOf|containsChild|childOf|containsDescendants):/;

/** Whether the command holding the `point:` at `index` also selects an element: its sibling keys. */
export const selectsElement = (lines: string[], index: number): boolean => {
  const indent = lines[index].search(/\S/);
  const sibling = (line: string) => line.search(/\S/) === indent && SELECTOR.test(line);
  for (let i = index - 1; i >= 0 && (lines[i].search(/\S/) >= indent || !lines[i].trim()); i--) if (sibling(lines[i])) return true;
  for (let i = index + 1; i < lines.length && (lines[i].search(/\S/) >= indent || !lines[i].trim()); i++) if (sibling(lines[i])) return true;
  return false;
};

export const checkFlow = (
  text: string,
  file: string,
  capturePoints: string[],
  held: Record<string, string[]> = {},
  emptied: Record<string, string[]> = {},
  failed: Record<string, string[]> = {},
): Failure[] => {
  const failures: Failure[] = [];
  const unknown = unknownCommands(text);
  if (unknown === null) failures.push({ id: "flow-command", message: "not a Maestro flow: a config document, then a command list, as valid YAML", file });
  for (const { name, line } of unknown ?? [])
    failures.push({ id: "flow-command", message: `${name} isn't a Maestro command (src/parity/maestro-commands.ts lists them)`, file, line });
  // A wait (`extendedWaitUntil`) may match text: some state shows only in an element's label, as
  // when RN's iOS build merges a card into one accessibility element and its badge's test ID is
  // never exposed. Taps, scrolls and assertions select by test ID, or, when the RN element has none,
  // by its text or accessibility label under a `# by text: <why>` comment. Never by a screen point:
  // a point lands on a different element on each screen size.
  let waitIndent: number | null = null;
  // The command a `# by text:` comment covers: the indent of its `-`, while its lines last.
  let byText: number | null = null;
  let pending = false;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const indent = line.search(/\S/);
    if (indent >= 0 && waitIndent !== null && indent <= waitIndent) waitIndent = null;
    if (/^\s*-\s*extendedWaitUntil:\s*$/.test(line)) waitIndent = indent;
    if (/^\s*#\s*by text:\s*\S/.test(line)) pending = true;
    else if (/^\s*-\s/.test(line)) {
      if (pending) [byText, pending] = [indent, false];
      else if (byText !== null && indent <= byText) byText = null;
    }
    const allowed = waitIndent !== null || byText !== null;
    const textSelector = /^\s*(-\s*)?text:\s/.test(line) && !allowed;
    if (textSelector || (!allowed && /^\s*-\s*(tapOn|assertVisible|assertNotVisible|scrollUntilVisible|longPressOn|doubleTapOn):\s*["']?[^\s{]/.test(line)))
      failures.push({
        id: "flow-selector",
        message: "select by test ID (id:); when the RN element has none, by its text or label under a `# by text: <why>` comment (an extendedWaitUntil may always wait on text)",
        file,
        line: index + 1,
      });
    // A point is screen-relative unless the command also has a selector, which makes it relative
    // to that element (a spot inside a card): only a bare `point:` depends on the screen's size.
    if (/^\s*(-\s*)?point:\s/.test(line) && !selectsElement(lines, index))
      failures.push({
        id: "flow-point-tap",
        message: "a screen point lands on a different element on each screen size: select the element by test ID, or by its text or label under a `# by text: <why>` comment (a point under a selector is relative to that element and fine)",
        file,
        line: index + 1,
      });
  });
  for (const point of capturePoints)
    if (!new RegExp(`takeScreenshot:\\s*["']?${point.replace(/\./g, "\\.")}["']?\\s*$`, "m").test(text))
      failures.push({ id: "flow-capture", message: `no takeScreenshot: ${point}`, file });
  const holds = flowHolds(text);
  for (const point of capturePoints) {
    const missing = (held[point] ?? []).filter((operation) => !holds.includes(operation));
    if (missing.length)
      failures.push({
        id: "flow-transient-unheld",
        message: `${point} is short-lived: hold ${missing.join(", ")} with a "# hold: ${(held[point] ?? []).join(", ")}" header`,
        file,
      });
  }
  const empties = flowEmpties(text);
  for (const point of capturePoints) {
    const missing = (emptied[point] ?? []).filter((operation) => !empties.includes(operation));
    if (missing.length)
      failures.push({
        id: "flow-empty-unmocked",
        message: `${point} is an empty state: empty ${missing.join(", ")} with a "# empty: ${(emptied[point] ?? []).join(", ")}" header`,
        file,
      });
  }
  const fails = flowFails(text);
  for (const point of capturePoints) {
    const missing = (failed[point] ?? []).filter((operation) => !fails.includes(operation));
    if (missing.length)
      failures.push({
        id: "flow-fail-unmocked",
        message: `${point} is an error state: fail ${missing.join(", ")} with a "# fail: ${(failed[point] ?? []).join(", ")}" header`,
        file,
      });
  }
  // The runner seeds the mocks before the first launch, and clearState wipes them with the app's
  // data (auth.login's sign-in request went through, 2026-11-22).
  const mocked = [...holds, ...empties, ...fails];
  if (mocked.length && startsSignedOut(text))
    failures.push({
      id: "flow-mocks-cleared",
      message: `launchApp clearState wipes the seeded mocks (${mocked.join(", ")}): start with runFlow ${SIGN_OUT_SUBFLOW} instead`,
      file,
    });
  return failures;
};

type TestRun = { compile: Failure[]; failures: Failure[]; outcomes: Outcome[]; log: string };

/** Builds and runs the feature's behavior tests (not snapshots), returning each test's outcome. */
/** Minutes a feature's tests may run (`test_timeout_minutes`): past it one is hung, or far too slow. */
const testTimeout = () => config().test_timeout_minutes ?? CONFIG_DEFAULTS.test_timeout_minutes;

/**
 * The failure for tests stopped at the time limit, naming those that started and didn't finish when
 * the output shows them (Swift Testing buffers its output when it isn't a terminal, so often it doesn't).
 */
export const timedOut = (what: string, output: string, log: string): Failure => {
  const started = [...output.matchAll(/Test (\w+)\(\) started/g)].map(([, name]) => name);
  const finished = new Set([...output.matchAll(/Test (\w+)\(\) (?:passed|failed)/g)].map(([, name]) => name));
  const running = [...new Set(started.filter((name) => !finished.has(name)))];
  return {
    id: "test-timeout",
    message: `${what} ran past ${testTimeout()} minutes and were stopped: a test is hung, or far too slow${running.length ? ` (still running: ${running.join(", ")})` : ""}. Run each suite on its own to find it; a locked test's own slowness is an escalation, not a change to the test`,
    artifact: log,
  };
};

export const runBehaviorTests = (scope: Scope, dir: string): TestRun => {
  const paths = featurePaths(scope.feature, scope.platform);
  // Logs are reported relative to the feature's root.
  const save = (name: string, content: string) => {
    writeArtifact(join(scope.root, dir, name), content);
    return join(dir, name);
  };
  if (scope.platform === "ios") {
    const build = run("swift", ["build", "--package-path", "ios/Modules", "--build-tests"], { cwd: scope.root });
    const buildLog = save("ios-build.log", `${build.stdout}\n${build.stderr}`);
    const compile = parseSwiftCompile(`${build.stdout}\n${build.stderr}`).map((f) => ({ ...f, artifact: buildLog }));
    if (compile.length || build.status !== 0)
      return { compile: compile.length ? compile : [{ id: "build-failed", message: "swift build failed", artifact: buildLog }], failures: [], outcomes: [], log: buildLog };
    const test = run("swift", ["test", "--package-path", "ios/Modules", "--skip-build", "--filter", `${paths.names.__Name__}FeatureTests`], { cwd: scope.root, timeoutMinutes: testTimeout() });
    const output = `${test.stdout}\n${test.stderr}`;
    const log = save("ios-test.log", output);
    if (test.timedOut) return { compile: [timedOut(`${paths.names.__Name__}FeatureTests`, output, log)], failures: [], outcomes: [], log };
    return { compile: [], failures: [...parseSwiftTesting(output, join(scope.root, "ios/Modules/Tests")), ...parseXCTest(output)], outcomes: [...swiftTestingOutcomes(output), ...xctestOutcomes(output)], log };
  }
  const results = join(scope.root, `android/feature/${paths.names.__module__}/build/test-results/testDebugUnitTest`);
  rmSync(results, { recursive: true, force: true });
  // Gradle compiles the tests in the same run: the build's time, then the tests'.
  const outcome = run("./gradlew", ["--console=plain", "-q", `:feature:${paths.names.__module__}:testDebugUnitTest`, "--rerun"], {
    cwd: join(scope.root, "android"),
    timeoutMinutes: config().build_timeout_minutes + testTimeout(),
  });
  const log = save("android.log", `${outcome.stdout}\n${outcome.stderr}`);
  if (outcome.timedOut) return { compile: [timedOut(`:feature:${paths.names.__module__}:testDebugUnitTest`, `${outcome.stdout}\n${outcome.stderr}`, log)], failures: [], outcomes: [], log };
  const compile = parseKotlinCompile(`${outcome.stdout}\n${outcome.stderr}`).map((f) => ({ ...f, artifact: log }));
  if (compile.length) return { compile, failures: [], outcomes: [], log };
  const xml = existsSync(results)
    ? readdirSync(results)
        .filter((f) => f.endsWith(".xml") && !/Snapshot/.test(f))
        .map((f) => readFileSync(join(results, f), "utf8"))
        .join("\n")
    : "";
  if (!xml && outcome.status !== 0) return { compile: [{ id: "build-failed", message: "gradle failed; see the log", artifact: log }], failures: [], outcomes: [], log };
  return { compile: [], failures: parseJUnitXml(xml, log), outcomes: junitOutcomes(xml), log };
};

/** rn2native lint's findings in `files` (the scope's test files), as `lint` failures. */
export const lintFindings = (output: string, files: string[], artifact?: string): Failure[] => {
  let parsed: { failures?: Failure[] } | null = null;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [{ id: "lint-failed", message: "rn2native lint printed no result", ...(artifact ? { artifact } : {}) }];
  }
  return (parsed?.failures ?? []).filter((f) => typeof f.file === "string" && files.includes(f.file)).map((f) => ({ ...f, id: "lint", ...(artifact ? { artifact } : {}) }));
};

const lintFiles = (scope: Scope, dir: string, files: string[]): Failure[] => {
  const step = run(tool("lint"), ["--changed"], { cwd: scope.root });
  const log = join(dir, "lint.json");
  writeArtifact(join(scope.root, log), step.stdout);
  return lintFindings(step.stdout, files, log);
};

/**
 * New tests must fail on the stub; tests from before must still pass, except those locked for a
 * checkpoint later in plan order (`later`), which fail until it is ported (as the behavior gate
 * treats them). A plan reordered after a lock leaves such tests in the tree. In a `covered`
 * checkpoint, whose behavior an earlier one built, new tests may pass on the stub, but must run.
 */
export const judgeOutcomes = (outcomes: Outcome[], declared: string[], baseline: string[], later: string[] = [], covered = false): Failure[] => {
  const failures: Failure[] = [];
  const added = declared.filter((name) => !baseline.includes(name));
  if (!added.length) failures.push({ id: "no-new-tests", message: "no new tests: write one per behavior and edge line of the checkpoint" });
  for (const name of added) {
    const outcome = outcomes.find((o) => o.name === name);
    if (!outcome) failures.push({ id: "test-not-run", message: `${name} didn't run` });
    else if (outcome.passed && !covered) failures.push({ id: "passes-on-stub", message: `${name} passes before the checkpoint is implemented, so it tests nothing new` });
  }
  for (const name of baseline.filter((n) => declared.includes(n) && !later.includes(n))) {
    const outcome = outcomes.find((o) => o.name === name);
    if (outcome && !outcome.passed) failures.push({ id: "existing-test-failed", message: `${name} passed before this checkpoint's tests and fails now` });
  }
  return failures;
};

export const testsCheck = (args: string[]): Result => {
  const scope = parseScope(args, "rn2native tests check <feature> <checkpoint> <ios|android>");
  const state = readState(scope);
  if (!state) throw new Stop("BLOCKED", { id: "tests-unstarted", message: `run rn2native tests start ${scope.feature} ${scope.checkpoint} ${scope.platform} first` });
  const lock = readLock(scope.root, scope.feature);
  const flow = flowPath(scope.feature, scope.checkpoint);
  const flowLocked = Object.values(lock.tests).some((t) => t.flow === flow);
  const owns = ownsShared(scope);
  const dir = join("evidence/tests", scope.feature, scope.checkpoint, scope.platform, stamp());
  const mine = changedFiles(scope.root).filter((path) => !otherLanes(path, scope.platform, owns));
  const failures: Failure[] = outsideWrite(mine, testWritePaths(scope, flowLocked, owns)).map((path) => ({
    id: "outside-write",
    message: `${path} is outside this scope's write paths`,
    file: path,
  }));
  // The flow is this scope's to check when it writes it (not the Android lane's, beside iOS).
  if (!flowLocked && owns) {
    const states = checkpointOf(scope).lines.flatMap((l) => (l.kind === "state" ? [l.state] : []));
    if (!existsSync(join(scope.root, flow))) failures.push({ id: "flow-missing", message: `${flow} doesn't exist`, file: flow });
    else {
      const manifest = loadManifest(scope.root);
      const featureStates = findFeature(manifest, scope.feature).states;
      const held = Object.fromEntries(featureStates.flatMap((state) => (state.hold ? [[state.id, state.hold]] : [])));
      const emptied = Object.fromEntries(featureStates.flatMap((state) => (state.empty ? [[state.id, state.empty]] : [])));
      const failed = Object.fromEntries(featureStates.flatMap((state) => (state.fail ? [[state.id, state.fail]] : [])));
      failures.push(...checkFlow(readFileSync(join(scope.root, flow), "utf8"), flow, states, held, emptied, failed));
    }
  }
  // The gate lints these files too; once locked, only the owner can fix them.
  failures.push(...lintFiles(scope, dir, Object.keys(hashes(scope, flowLocked))));
  const tests = runBehaviorTests(scope, dir);
  failures.push(...tests.compile);
  if (!tests.compile.length) failures.push(...judgeOutcomes(tests.outcomes, declaredIn(scope), state.baseline, lockedLater(scope), coveredBy(checkpointOf(scope)) !== null));
  // Tests that otherwise pass get the test review before they can be locked.
  let review = state.review;
  if (!failures.length) {
    const now = hashes(scope, flowLocked);
    const outcome = reviewTests(scope, dir, Object.keys(now));
    if (outcome.status !== "PASS") return result("tests check", outcome.status, outcome.failures, { new_tests: declaredIn(scope).filter((n) => !state.baseline.includes(n)) }, { artifacts: dir });
    const round = reviewRound(state.review, reviewHash(now), outcome.findings);
    review = round.state;
    if (!round.pass) failures.push(...outcome.failures);
  }
  // A new flow must pass on RN before it's locked: capture it now, which also makes the reference.
  let rnCheck: string | undefined;
  if (!failures.length && !flowLocked && owns) {
    const checked = checkOnRn(scope, flow);
    rnCheck = checked.note;
    if (checked.failure) failures.push(checked.failure);
  }
  const passed = !failures.length;
  const noProgress = recordProgress(`tests-${scope.feature}-${scope.checkpoint}-${scope.platform}`, failures.length, passed, failures.map((f) => failureKey("tests", f)));
  writeState(scope, { ...state, ...(passed ? { checked: hashes(scope, flowLocked) } : {}), ...(review ? { review } : {}) });
  return result(
    "tests check",
    passed ? "PASS" : "FAIL",
    failures,
    {
      new_tests: declaredIn(scope).filter((n) => !state.baseline.includes(n)),
      failing_as_expected: failures.length ? undefined : true,
      no_progress: noProgress,
      tests: tests.failures.length,
      ...(rnCheck ? { rn_check: rnCheck } : {}),
      ...(review ? { review: { round: review.round, findings: review.findings.length, accepted: passed && review.findings.length > 0 } } : {}),
    },
    { artifacts: dir },
  );
};

/**
 * What an RN capture of a new flow says about it: a FAIL is the flow's (`flow-rn-failed`, for the
 * tests worker to fix); a device or build trouble skips the check, and `rn2native run` captures it later.
 */
export const judgeRnCapture = (outcome: Result | Stop, platform: string): { failure?: Failure; note: string } => {
  if (outcome instanceof Stop) return { note: `skipped: ${outcome.failure.id}: ${outcome.failure.message}` };
  if (outcome.status === "PASS") return { note: `passed on RN (${platform}): ${String((outcome.data as { reference?: string }).reference ?? "")}` };
  if (outcome.status !== "FAIL") return { note: `skipped: ${outcome.status} ${outcome.failures.map((f) => f.id).join(", ")}` };
  const why = outcome.failures.map((f) => f.message).slice(0, 3).join("; ");
  return {
    note: "failed on RN",
    failure: {
      id: "flow-rn-failed",
      message: `the flow doesn't pass on the RN reference (${platform}): ${why}; logs in ${outcome.artifacts ?? "the capture"}. A checkpoint flow must pass on RN: fix the flow's steps or setup, not what it checks of the feature, and assert a fix decision's behavior in the behavior tests, not the flow`,
    },
  };
};

/** Runs a new flow on the platform's RN reference device, unless a capture of it as it is exists. */
const checkOnRn = (scope: Scope, flow: string): { failure?: Failure; note: string } => {
  if (!referenceDevice(scope.platform)) return { note: `skipped: no RN reference device for ${scope.platform}` };
  if (capturedCurrent(referenceDir(scope.root, scope.platform, { id: flow, feature: scope.feature, checkpoint: scope.checkpoint }), join(scope.root, flow), true))
    return { note: "passed on RN: captured before, unchanged" };
  try {
    return judgeRnCapture(captureReference([scope.feature, scope.checkpoint], scope.platform, { unlocked: true }), scope.platform);
  } catch (error) {
    if (error instanceof Stop) return judgeRnCapture(error, scope.platform);
    throw error;
  }
};

/** sha256 of each file the lock covers: test sources, the flow, changed fixtures (shared and e2e). */
const hashes = (scope: Scope, flowLocked: boolean): Record<string, string> => {
  // The other lane's flow and fixtures aren't this scope's (ownsShared): its lock covers them.
  const owns = ownsShared(scope);
  const files = [
    // Snapshots are for iteration, not behavior, so the implementer keeps them (not locked).
    ...listFiles(scope.root, featurePaths(scope.feature, scope.platform).tests).filter((f) => !/Snapshot/.test(f)),
    ...(flowLocked || !owns ? [] : [flowPath(scope.feature, scope.checkpoint)]),
    ...(owns ? changedFiles(scope.root).filter((p) => p.startsWith("shared/fixtures/") || p.startsWith("shared/e2e/fixtures/")) : []),
  ].filter((f) => existsSync(join(scope.root, f)));
  return Object.fromEntries(files.sort().map((f) => [f, fileHash(join(scope.root, f))]));
};

// --- lock ---------------------------------------------------------------------------------

export const testsLock = (args: string[]): Result => {
  const scope = parseScope(args, "rn2native tests lock <feature> <checkpoint> <ios|android>");
  const state = readState(scope);
  const lock = readLock(scope.root, scope.feature);
  const key = scopeKey(scope.checkpoint, scope.platform);
  if (lock.tests[key]) throw new Stop("BLOCKED", { id: "tests-locked", message: `${key} is already locked` });
  const flow = flowPath(scope.feature, scope.checkpoint);
  const flowLocked = Object.values(lock.tests).some((t) => t.flow === flow);
  const now = hashes(scope, flowLocked);
  if (!state?.checked || sha256(JSON.stringify(state.checked)) !== sha256(JSON.stringify(now)))
    throw new Stop("BLOCKED", { id: "tests-unchecked", message: `the tests changed since the last passing tests check (or never passed): rn2native tests check ${args.join(" ")}` });
  if (!state.review || state.review.hash !== reviewHash(now))
    throw new Stop("BLOCKED", { id: "tests-unreviewed", message: `these tests have no test review: rn2native tests check ${args.join(" ")}` });
  // The Android lane's tests, checked and reviewed while the iOS lane still writes the flow: the lane
  // locks them once iOS has locked the flow (rn2native run --parallel), so the agent's work is done.
  if (!flowLocked && !ownsShared(scope)) {
    writeState(scope, { ...state, deferred: true });
    return result("tests lock", "PASS", [], { scope: key, deferred: true, commit: null, waits_for: `the iOS lane to lock ${flow}`, files: Object.keys(now) });
  }
  lock.tests[key] = {
    files: now,
    tests: declaredIn(scope).filter((n) => !state.baseline.includes(n)),
    flow: flowLocked ? null : flow,
    locked_at: new Date().toISOString(),
    review: {
      rounds: state.review.round,
      findings: state.review.findings.map((f) => ({ severity: f.severity, rule: f.rule, problem: f.problem, locations: f.locations })),
    },
  };
  // The write and its commit under the repo lock: the other lane's integrity gate never sees the
  // lock written but not committed.
  const commit = withRepoLock(scope.root, () => {
    writeLock(scope.root, lock);
    return commitPaths(scope.root, [...testWritePaths(scope, flowLocked).filter((p) => existsSync(join(scope.root, p))), `plans/${scope.feature}.lock`], `tests: ${scope.feature} ${key}`, `Port-Tests: ${scope.feature}/${key}`);
  });
  return result("tests lock", "PASS", [], { lock: `plans/${scope.feature}.lock`, scope: key, files: Object.keys(now), commit, accepted_findings: state.review.findings.length });
};

/**
 * Whether the scope's lock was deferred (the Android lane's, beside iOS) and its tests are as they
 * were checked: `rn2native run`'s lane then runs `rn2native tests lock` itself instead of the tests agent.
 */
export const deferredLock = (root: string, feature: string, checkpoint: string, platform: Platform): boolean => {
  const scope = { feature, checkpoint, platform, root };
  const state = readState(scope);
  if (!state?.deferred || !state.checked) return false;
  const lock = readLock(root, feature);
  if (lock.tests[scopeKey(checkpoint, platform)]) return false;
  const flowLocked = Object.values(lock.tests).some((t) => t.flow === flowPath(feature, checkpoint));
  return sha256(JSON.stringify(state.checked)) === sha256(JSON.stringify(hashes(scope, flowLocked)));
};

// --- relock (the owner's) --------------------------------------------------------------------

/** The locked files whose hash changed (or that are gone), and their new hashes (pure, for tests). */
export const relockedFiles = (locked: Record<string, string>, current: (file: string) => string | null): { files: Record<string, string>; changed: string[] } => {
  const files: Record<string, string> = {};
  const changed: string[] = [];
  for (const [file, hash] of Object.entries(locked)) {
    const now = current(file);
    if (now !== null) files[file] = now;
    if (now !== hash) changed.push(file);
  }
  return { files, changed };
};

/**
 * The scope's required test names after a relock (pure, for tests): the names the locked files
 * declared at the scope's lock commit (`before`) against what they declare now (`after`). A test
 * gone from the files is no longer required; one the change added is.
 */
export const relockedTests = (locked: string[], before: string[], after: string[]): { tests: string[]; added: string[]; removed: string[] } => {
  const removed = locked.filter((n) => before.includes(n) && !after.includes(n));
  const added = after.filter((n) => !before.includes(n) && !locked.includes(n));
  return { tests: [...locked.filter((n) => !removed.includes(n)), ...added], added, removed };
};

/** Test names a locked file declared at the scope's `rn2native tests lock` commit (none when it had no such file). */
const declaredAtLock = (root: string, feature: string, key: string, files: string[]): string[] => {
  const commit = run("git", ["log", "-1", "--format=%H", "--fixed-strings", `--grep=Port-Tests: ${feature}/${key}`, "HEAD"], { cwd: root, timeoutMinutes: 1 }).stdout.trim();
  if (!commit) return [];
  return files.flatMap((file) => {
    const shown = run("git", ["show", `${commit}:${file}`], { cwd: root, timeoutMinutes: 1 });
    return shown.status === 0 && /\.(swift|kt)$/.test(file) ? declaredTests(shown.stdout) : [];
  });
};

// A worker under `rn2native agent run` has RN2NATIVE_AGENT_RUN set.
const notWorker = () => !process.env[HANDOFF_ENV];

export const testsRelock = (args: string[], allowed = notWorker()): Result => {
  const usage = 'rn2native tests relock <feature> <checkpoint> <ios|android> --reason "<one line>"';
  // The owner or the session orchestrating for them (AGENTS.md), never an `rn2native agent run` worker:
  // the agent that wrote or ports to the tests can't change them. The reason is recorded in the lock.
  if (!allowed) throw new Stop("BLOCKED", { id: "worker-refused", message: "rn2native tests relock isn't a worker's: the owner or the orchestrating session runs it" });
  const { options, positional } = parseArgs(args, ["reason"]);
  const reason = options.reason?.trim() ?? "";
  if (!reason || reason.includes("\n") || reason.length > 400) throw new UsageError(`--reason is one line of at most 400 characters: ${usage}`);
  const secrets = findSecrets(reason, accountSecrets());
  if (secrets.length) throw new Stop("BLOCKED", { id: "redaction", message: `the reason looks like it holds a secret (${[...new Set(secrets)].join(", ")})` });
  const scope = parseScope(positional, usage);
  const lock = readLock(scope.root, scope.feature);
  const key = scopeKey(scope.checkpoint, scope.platform);
  const locked = lock.tests[key];
  if (!locked) throw new Stop("BLOCKED", { id: "tests-unlocked", message: `${key} isn't locked: rn2native tests lock ${positional.join(" ")}` });
  const { files, changed } = relockedFiles(locked.files, (file) => (existsSync(join(scope.root, file)) ? fileHash(join(scope.root, file)) : null));
  // The names the lock requires follow the files: a relock that only re-hashed them (before this
  // was fixed) left a removed test required, which no gate could then run.
  const testsNow = Object.keys(files).filter((f) => /\.(swift|kt)$/.test(f)).flatMap((f) => declaredTests(readFileSync(join(scope.root, f), "utf8")));
  const names = relockedTests(locked.tests, declaredAtLock(scope.root, scope.feature, key, Object.keys(locked.files)), testsNow);
  if (!changed.length && !names.added.length && !names.removed.length)
    throw new Stop("BLOCKED", { id: "nothing-changed", message: `the files locked for ${key} haven't changed` });
  const dir = join("evidence/tests", scope.feature, scope.checkpoint, scope.platform, `${stamp()}-relock`);
  const lint = lintFiles(scope, dir, changed.filter((f) => f in files));
  if (lint.length) return result("tests relock", "FAIL", lint, { scope: key, changed }, { artifacts: dir });
  const relock = { at: new Date().toISOString(), reason, files: changed, ...(names.added.length || names.removed.length ? { added: names.added, removed: names.removed } : {}) };
  lock.tests[key] = { ...locked, files, tests: names.tests, relocks: [...(locked.relocks ?? []), relock] };
  const commit = withRepoLock(scope.root, () => {
    writeLock(scope.root, lock);
    return commitPaths(scope.root, [...changed, `plans/${scope.feature}.lock`], `tests: relock ${scope.feature} ${key}`, `Port-Tests-Relock: ${scope.feature}/${key}`);
  });
  return result("tests relock", "PASS", [], { lock: `plans/${scope.feature}.lock`, scope: key, changed, added: names.added, removed: names.removed, commit });
};

export const tests = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "start") return testsStart(rest);
  if (sub === "check") return testsCheck(rest);
  if (sub === "lock") return testsLock(rest);
  if (sub === "relock") return testsRelock(rest);
  throw new UsageError("rn2native tests start|check|lock <feature> <checkpoint> <ios|android> | rn2native tests relock <feature> <checkpoint> <ios|android> --reason \"<one line>\"");
};
