// rn2native scaffold list|apply|verify and rn2native feature render (tooling-contract.md §2).

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MARKER, PACKAGE_SWIFT, REGISTRY, ROUTES, addEntries, addSwiftFeature, apply, listTemplates, names } from "../scaffolder/scaffold.ts";
import { recordRun } from "./gate.ts";
import { commitPaths } from "./plan.ts";
import { junitFailures, parseKotlinCompile, parseSwiftCompile, parseSwiftTesting, parseXCTest } from "./parse.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, type Run, parseArgs, platformArg, recordProgress, run, stamp, writeArtifact } from "./util.ts";
import { HANDOFF_ENV } from "./handoff.ts";
import { branchFor, featureRoot } from "./worktree.ts";
import { tool } from "../home.ts";

type Platform = "ios" | "android";

const featureNames = (feature: string) => {
  if (!/^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)+$/.test(feature)) throw new UsageError(`"${feature}" is not a feature id like timeline.index`);
  return names(feature);
};

/** Fails with BLOCKED when the feature module hasn't been scaffolded on `platform`. */
const requireModule = (feature: string, platform: Platform) => {
  const n = featureNames(feature);
  const path = platform === "ios" ? `ios/Modules/Sources/Features/${n.__Name__}` : `android/feature/${n.__module__}`;
  if (!existsSync(join(ROOT, path)))
    throw new Stop("BLOCKED", { id: "feature-missing", message: `${path} doesn't exist: rn2native scaffold apply feature ${feature} --platform ${platform}` });
  return n;
};

/** Saves a step's output under `dir` and returns the repo-relative log path. */
const log = (dir: string, step: string, outcome: Run) => {
  const path = join(dir, `${step}.log`);
  writeArtifact(join(ROOT, path), `${outcome.stdout}\n--- stderr ---\n${outcome.stderr}`);
  return path;
};

/** A step that failed without a parseable failure still reports one, pointing at its log. */
const orGeneric = (failures: Failure[], outcome: Run, id: string, step: string, artifact: string): Failure[] => {
  if (failures.length || outcome.status === 0) return failures;
  if (outcome.timedOut) return [{ id, message: `${step} timed out`, artifact }];
  return [{ id, message: `${step} failed (exit ${outcome.status}); see the log`, artifact }];
};

const gradle = (args: string[], env: NodeJS.ProcessEnv = process.env) => run("./gradlew", ["--console=plain", "-q", ...args], { cwd: join(ROOT, "android"), env });

/** Builds and runs the feature's test targets. `snapshotsOnly` runs just the snapshot target, with `env` (render). */
const buildAndTest = (platform: Platform, feature: string, dir: string, options: { snapshotsOnly?: boolean; env?: NodeJS.ProcessEnv } = {}): Failure[] => {
  const n = featureNames(feature);
  const env = options.env ?? process.env;
  if (platform === "ios") {
    const build = run("swift", ["build", "--package-path", "ios/Modules", "--build-tests"], { env });
    const buildLog = log(dir, "ios-build", build);
    const compile = orGeneric(parseSwiftCompile(`${build.stdout}\n${build.stderr}`), build, "build-failed", "swift build", buildLog);
    if (compile.length) return compile.map((f) => ({ ...f, artifact: buildLog }));
    const filter = options.snapshotsOnly ? `${n.__Name__}FeatureSnapshots` : `${n.__Name__}Feature`;
    const test = run("swift", ["test", "--package-path", "ios/Modules", "--skip-build", "--filter", filter], { env });
    const testLog = log(dir, "ios-test", test);
    const output = `${test.stdout}\n${test.stderr}`;
    if (test.status === 0 && /No matching test cases were run/.test(output))
      return [{ id: "test-missing", message: `no tests matched ${filter}`, artifact: testLog }];
    return orGeneric([...parseSwiftTesting(output), ...parseXCTest(output)], test, "test-failed", "swift test", testLog).map((f) => ({ ...f, artifact: testLog }));
  }
  const task = `:feature:${n.__module__}:testDebugUnitTest`;
  const outcome = gradle(options.snapshotsOnly ? [task, "--tests", "*SnapshotTest"] : [task], env);
  const gradleLog = log(dir, "android", outcome);
  const compile = parseKotlinCompile(`${outcome.stdout}\n${outcome.stderr}`).map((f) => ({ ...f, artifact: gradleLog }));
  if (compile.length) return compile;
  const tests = junitFailures(join(ROOT, `android/feature/${n.__module__}/build/test-results/testDebugUnitTest`));
  return orGeneric(tests, outcome, "build-failed", "gradle", gradleLog);
};

// --- scaffold -----------------------------------------------------------------------------

export const scaffold = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "list") return result("scaffold list", "PASS", [], { templates: listTemplates() });
  if (sub === "apply") {
    const { options, positional } = parseArgs(rest, ["platform"]);
    const [template, feature] = positional;
    if (!template || !feature || positional.length !== 2) throw new UsageError("rn2native scaffold apply <template> <feature> --platform ios|android|both");
    const outcome = apply(template, feature, platformArg(options.platform, true));
    if (outcome.status === "PASS") {
      const id = `${feature}-scaffold-${stamp()}`;
      recordRun(ROOT, id, "scaffold", { feature, ...(options.platform !== "both" ? { platform: options.platform } : {}) });
      return result("scaffold apply", "PASS", [], outcome.data, { run_id: id });
    }
    if (outcome.status === "INVALID") throw new UsageError(outcome.failures.map((f) => f.message).join("; "));
    return result("scaffold apply", outcome.status, outcome.failures);
  }
  if (sub === "verify") {
    const { options, positional } = parseArgs(rest, ["platform"]);
    const [feature] = positional;
    if (!feature || positional.length !== 1) throw new UsageError("rn2native scaffold verify <feature> --platform ios|android|both");
    return verify(feature, platformArg(options.platform, true));
  }
  throw new UsageError("rn2native scaffold list | apply <template> <feature> --platform <p>|both | verify <feature> --platform <p>|both");
};

/** What scaffolding a feature writes on `platforms`: its module and test targets, and the shell registrations. */
export const scaffoldPaths = (feature: string, platforms: Platform[]): string[] => {
  const n = featureNames(feature);
  return platforms.flatMap((platform) =>
    platform === "ios"
      ? [
          "ios/Modules/Package.swift",
          REGISTRY.ios,
          `ios/Modules/Sources/Features/${n.__Name__}`,
          `ios/Modules/Tests/Features/${n.__Name__}Tests`,
          `ios/Modules/Tests/Features/${n.__Name__}Snapshots`,
        ]
      : [REGISTRY.android, `android/feature/${n.__module__}`],
  );
};

/**
 * Commits the verified scaffold on the feature's branch (`Port-Scaffold: <feature>`), so the next
 * step starts from a clean tree. Anywhere else (main, CI) nothing is committed.
 */
const commitScaffold = (feature: string, platforms: Platform[]): string | null => {
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, timeoutMinutes: 1 }).stdout.trim();
  if (branch !== `feature/${feature}`) return null;
  const paths = scaffoldPaths(feature, platforms).filter((path) => existsSync(join(ROOT, path)));
  return commitPaths(ROOT, paths, `scaffold: ${feature}`, `Port-Scaffold: ${feature}`);
};

/** Generators fresh, then for each platform: the empty feature builds and its test targets run. */
export const verify = (feature: string, platforms: Platform[]): Result => {
  for (const platform of platforms) requireModule(feature, platform);
  const dir = join("evidence/scaffold", feature, stamp());
  const gen = run(tool("gen"), ["--check", "swift", "kotlin"]);
  const genLog = log(dir, "gen-check", gen);
  const failures: Failure[] = gen.status === 0 ? [] : [{ id: "generated-stale", message: "committed Swift or Kotlin doesn't match shared/: run rn2native gen", artifact: genLog }];
  const durations: Record<string, number> = {};
  for (const platform of platforms) {
    const started = Date.now();
    failures.push(...buildAndTest(platform, feature, dir).map((f) => ({ ...f, platform })));
    durations[platform] = Date.now() - started;
  }
  const status = failures.length ? "FAIL" : "PASS";
  const noProgress = recordProgress(`scaffold-verify-${feature}-${platforms.join("+")}`, failures.length, !failures.length, failures.map((f) => f.id));
  const commit = status === "PASS" ? commitScaffold(feature, platforms) : null;
  return result("scaffold verify", status, failures, { feature, platforms, durations, no_progress: noProgress, commit }, { artifacts: dir });
};

// --- feature render -----------------------------------------------------------------------

/** `--states` is a JSON object: state name → state. */
export const parseStates = (json: string | undefined): Record<string, unknown> | undefined => {
  if (json === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new UsageError("--states must be JSON: {\"<name>\": <state>, …}");
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length)
    throw new UsageError("--states must be a non-empty object: {\"<name>\": <state>, …}");
  for (const name of Object.keys(value)) if (!/^[\w.-]+$/.test(name)) throw new UsageError(`state name "${name}" must be letters, digits, ".", "-" or "_"`);
  return value as Record<string, unknown>;
};

/** `--actions` is a JSON array of actions in Swift's enum coding: [{"onAppear": {}}, {"select": {"id": 3}}]. */
export const parseActions = (json: string | undefined): unknown[] => {
  let value: unknown;
  try {
    value = JSON.parse(json ?? "");
  } catch {
    throw new UsageError('--actions must be JSON: [{"<case>": {<fields>}}, …]');
  }
  const ok =
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((a) => a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length === 1 && typeof Object.values(a)[0] === "object" && Object.values(a)[0] !== null);
  if (!ok) throw new UsageError('--actions must be a non-empty array of {"<case>": {<fields>}} objects, e.g. [{"onAppear": {}}]');
  return value as unknown[];
};

const drive = (rest: string[]): Result => {
  const usage = "rn2native feature drive <feature> --platform ios|android --actions <json>";
  const { options, positional } = parseArgs(rest, ["platform", "actions"]);
  const [id] = positional;
  if (!id || positional.length !== 1) throw new UsageError(usage);
  const [platform] = platformArg(options.platform);
  const actions = parseActions(options.actions);
  const n = requireModule(id, platform);
  const dir = join("evidence/drive", id, platform, stamp());
  const out = join(ROOT, dir, "states.json");
  writeArtifact(join(ROOT, dir, "actions.json"), JSON.stringify(actions, null, 2));
  const env: NodeJS.ProcessEnv = { ...process.env, RN2NATIVE_DRIVE_ACTIONS: JSON.stringify(actions), RN2NATIVE_DRIVE_OUT: out };
  let failures: Failure[];
  if (platform === "ios") {
    const build = run("swift", ["build", "--package-path", "ios/Modules", "--build-tests"], { env });
    const buildLog = log(dir, "ios-build", build);
    failures = orGeneric(parseSwiftCompile(`${build.stdout}\n${build.stderr}`), build, "build-failed", "swift build", buildLog);
    if (!failures.length) {
      const test = run("swift", ["test", "--package-path", "ios/Modules", "--skip-build", "--filter", `${n.__Name__}Drive`], { env });
      const testLog = log(dir, "ios-test", test);
      failures = orGeneric(parseSwiftTesting(`${test.stdout}\n${test.stderr}`), test, "drive-failed", "swift test", testLog).map((f) => ({ ...f, artifact: testLog }));
    }
  } else {
    const outcome = gradle([`:feature:${n.__module__}:testDebugUnitTest`, "--tests", "*DriveTest"], env);
    const gradleLog = log(dir, "android", outcome);
    failures = parseKotlinCompile(`${outcome.stdout}\n${outcome.stderr}`).map((f) => ({ ...f, artifact: gradleLog }));
    if (!failures.length) failures = orGeneric(junitFailures(join(ROOT, `android/feature/${n.__module__}/build/test-results/testDebugUnitTest`)), outcome, "drive-failed", "gradle", gradleLog);
  }
  if (!failures.length && !existsSync(out)) failures.push({ id: "drive-empty", message: "the drive test ran but wrote no states (is the feature's Drive test from the template there?)" });
  const states = failures.length ? [] : (JSON.parse(readFileSync(out, "utf8")).states as unknown[]);
  return result("feature drive", failures.length ? "FAIL" : "PASS", failures, { feature: id, platform, actions, states }, { artifacts: dir });
};

/** A registry's imports, its route cases (each a whole branch) and every other line. Null without the routes region. */
const registryParts = (text: string) => {
  const lines = text.split("\n").map((line) => line.trimEnd());
  const start = lines.findIndex((line) => line.trim() === ROUTES);
  const end = lines.findIndex((line, i) => i > start && /^(default\b|else ->)/.test(line.trim()));
  if (start < 0 || end < 0) return null;
  const indent = (line: string) => line.length - line.trimStart().length;
  const blocks: string[][] = [];
  for (const line of lines.slice(start + 1, end).filter(Boolean)) {
    if (indent(line) <= indent(lines[start]) || !blocks.length) blocks.push([line]);
    else blocks.at(-1)!.push(line);
  }
  const outside = [...lines.slice(0, start + 1), ...lines.slice(end)].filter(Boolean);
  return {
    imports: outside.filter((line) => line.startsWith("import ")),
    cases: blocks.map((block) => block.join("\n")),
    rest: new Set(outside.filter((line) => !line.startsWith("import "))),
  };
};

const routesOf = (block: string) => [...block.split("\n")[0].matchAll(/"([^"]+)"/g)].map((match) => match[1]);

/**
 * A scaffold-managed registry's conflict, settled when one side already holds every line of the
 * other (the import list reordered on one side, as swift-format leaves it, and a feature's import
 * and cases added on the other): that side. Given the merge base, it is also settled when `ours`
 * only added imports and route cases to it (each side scaffolded its own features): `theirs`, with
 * the imports and cases `ours` added written in as the scaffolder writes them. Null otherwise, and
 * when a route `ours` added is one `theirs` already draws.
 */
export const settleRegistry = (ours: string, theirs: string, base?: string, platform?: Platform): string | null => {
  const lines = (text: string) => new Set(text.split("\n").map((line) => line.trimEnd()).filter(Boolean));
  const [a, b] = [lines(ours), lines(theirs)];
  if ([...b].every((line) => a.has(line))) return ours;
  if ([...a].every((line) => b.has(line))) return theirs;
  if (base === undefined || !platform) return null;
  const [o, t, from] = [registryParts(ours), registryParts(theirs), registryParts(base)];
  if (!o || !t || !from) return null;
  const sameRest = o.rest.size === from.rest.size && [...o.rest].every((line) => from.rest.has(line));
  if (!sameRest || from.imports.some((line) => !o.imports.includes(line)) || from.cases.some((block) => !o.cases.includes(block))) return null;
  const imports = o.imports.filter((line) => !from.imports.includes(line) && !t.imports.includes(line));
  const cases = o.cases.filter((block) => !from.cases.includes(block) && !t.cases.includes(block));
  const drawn = new Set(t.cases.flatMap(routesOf));
  if (cases.some((block) => routesOf(block).some((route) => drawn.has(route)))) return null;
  const settled = addEntries(theirs, platform, imports, cases);
  const kept = lines(settled);
  return [...a, ...b].every((line) => kept.has(line)) ? settled : null;
};

/** Package.swift's scaffold feature names, and the file with that list emptied. Null without the list. */
const featureList = (text: string) => {
  const start = text.indexOf(MARKER);
  const end = start < 0 ? -1 : text.indexOf("]", start);
  if (end < 0) return null;
  return { names: [...text.slice(start, end).matchAll(/"(\w+)"/g)].map((match) => match[1]), rest: `${text.slice(0, start)}${text.slice(end)}` };
};

/**
 * Package.swift's conflict, settled when, against the merge base, `ours` only added names to the
 * scaffold's feature list: `theirs`, with those names added as `rn2native scaffold` adds them. Null
 * when `ours` changed anything else.
 */
export const settlePackage = (ours: string, theirs: string, base: string | undefined): string | null => {
  if (base === undefined) return null;
  const [o, t, from] = [featureList(ours), featureList(theirs), featureList(base)];
  if (!o || !t || !from || o.rest !== from.rest || from.names.some((name) => !o.names.includes(name))) return null;
  return o.names.filter((name) => !from.names.includes(name)).reduce(addSwiftFeature, theirs);
};

/**
 * `rn2native feature sync <feature>`: merges local main into the feature branch, in its worktree, so the
 * branch builds with what landed since (app fixes the gates' runs need). Uncommitted work stays as
 * it is. A conflict only in the files the scaffold writes is settled: a FeatureRegistry when one
 * side already holds the other or the branch only added imports and cases (settleRegistry),
 * Package.swift when the branch only added feature names (settlePackage); any other conflict is
 * aborted and reported, never resolved here.
 */
export const sync = (args: string[]): Result => {
  const [id] = args;
  if (!id || args.length !== 1) throw new UsageError("rn2native feature sync <feature>");
  if (process.env[HANDOFF_ENV]) throw new Stop("BLOCKED", { id: "worker-refused", message: "rn2native feature sync isn't a worker's: the orchestrating session runs it" });
  const root = featureRoot(id);
  if (run("git", ["branch", "--show-current"], { cwd: root }).stdout.trim() !== branchFor(id))
    throw new Stop("BLOCKED", { id: "wrong-branch", message: `${root} isn't on ${branchFor(id)}` });
  const before = run("git", ["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
  const merge = run("git", ["merge", "--no-edit", "main"], { cwd: root, timeoutMinutes: 2 });
  const conflicted = merge.status !== 0 ? conflictedPaths(root) : [];
  const settled = merge.status !== 0 && settleRegistries(root, conflicted);
  if (merge.status !== 0 && !settled) {
    run("git", ["merge", "--abort"], { cwd: root });
    const why = `${merge.stdout}\n${merge.stderr}`.trim().split("\n").slice(-3).join(" ");
    throw new Stop("BLOCKED", { id: "merge-conflict", message: conflictMessage(branchFor(id), conflicted, why) }, { conflicted, unsettled: conflicted.filter((path) => !isScaffoldFile(path)) });
  }
  const after = run("git", ["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
  return result("feature sync", "PASS", [], { worktree: root, branch: branchFor(id), merged: before !== after, head: after, settled: settled || [] });
};

const platformOf = (path: string) => (Object.keys(REGISTRY) as Platform[]).find((platform) => REGISTRY[platform] === path);

/** Whether `rn2native feature sync` settles a conflict in `path`: the registries and Package.swift the scaffold writes. */
export const isScaffoldFile = (path: string) => path === PACKAGE_SWIFT || platformOf(path) !== undefined;

const conflictedPaths = (root: string) => run("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: root }).stdout.split("\n").filter(Boolean);

/**
 * The aborted merge's message: every conflicted file, and the ones sync doesn't settle first, so a
 * conflict outside the scaffold's files isn't read as a registry the sync failed to settle (git's
 * last lines name only the last file it merged). `why` (git's tail) when no file was conflicted.
 */
export const conflictMessage = (branch: string, conflicted: string[], why: string): string => {
  const head = `merging main into ${branch} failed and was aborted`;
  if (!conflicted.length) return `${head}: ${why}`;
  const unsettled = conflicted.filter((path) => !isScaffoldFile(path));
  const scaffold = conflicted.filter(isScaffoldFile);
  if (!unsettled.length) return `${head}: the scaffold's ${scaffold.join(", ")} conflict in a way sync doesn't settle (a branch change beyond added imports, route cases or feature names)`;
  const also = scaffold.length ? `; also conflicted, which sync settles alone: ${scaffold.join(", ")}` : "";
  return `${head}: conflicts outside the scaffold's files, which sync never settles: ${unsettled.join(", ")}${also}`;
};

/** Settles a merge stopped only on conflicts in the files the scaffold writes and commits it; the files settled, or false. */
const settleRegistries = (root: string, conflicted: string[]): string[] | false => {
  if (!conflicted.length || !conflicted.every(isScaffoldFile)) return false;
  const resolved: Array<[string, string]> = [];
  for (const path of conflicted) {
    const side = (stage: number) => run("git", ["show", `:${stage}:${path}`], { cwd: root });
    const base = side(1);
    const [ours, theirs, from] = [side(2).stdout, side(3).stdout, base.status === 0 ? base.stdout : undefined];
    const text = path === PACKAGE_SWIFT ? settlePackage(ours, theirs, from) : settleRegistry(ours, theirs, from, platformOf(path));
    if (text === null) return false;
    resolved.push([path, text]);
  }
  for (const [path, text] of resolved) writeFileSync(join(root, path), text);
  run("git", ["add", ...conflicted], { cwd: root });
  return run("git", ["commit", "--no-edit"], { cwd: root }).status === 0 ? conflicted : false;
};

export const feature = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "drive") return drive(rest);
  if (sub === "sync") return sync(rest);
  if (sub !== "render") throw new UsageError("rn2native feature render|drive <feature> --platform ios|android [--states <json> | --actions <json>] | rn2native feature sync <feature>");
  const { options, positional } = parseArgs(rest, ["platform", "states"]);
  const [id] = positional;
  if (!id || positional.length !== 1) throw new UsageError("rn2native feature render <feature> --platform ios|android [--states <json>]");
  const [platform] = platformArg(options.platform);
  const states = parseStates(options.states);
  requireModule(id, platform);

  const dir = join("evidence/render", id, platform, stamp());
  const imagesDir = join(dir, "images");
  const env: NodeJS.ProcessEnv = { ...process.env, RN2NATIVE_RENDER_DIR: join(ROOT, imagesDir) };
  if (states) env.RN2NATIVE_RENDER_STATES = JSON.stringify(states);
  else delete env.RN2NATIVE_RENDER_STATES;
  const failures = buildAndTest(platform, id, dir, { snapshotsOnly: true, env });
  const images = existsSync(join(ROOT, imagesDir))
    ? readdirSync(join(ROOT, imagesDir))
        .filter((name) => name.endsWith(".png"))
        .sort()
        .map((name) => ({ state: name.slice(0, -4), path: join(imagesDir, name) }))
    : [];
  if (!failures.length && !images.length) failures.push({ id: "render-empty", message: "the snapshot target ran but wrote no images" });
  return result("feature render", failures.length ? "FAIL" : "PASS", failures, { feature: id, platform, images }, { artifacts: dir });
};
