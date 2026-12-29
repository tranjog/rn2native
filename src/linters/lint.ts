// rn2native lint: the one entry point for static checks: swift-format, ktlint + Compose rules (#10),
// and the architecture rules (#5): SwiftLint custom rules and Konsist tests (docs/architecture-*.md). `rn2native ci` (and so the pre-push hook)
// and `rn2native gate integrity` call it; #5 and #11 add their tools to TOOLS below.
//
//   rn2native lint [swift|kotlin ...] [--changed] [--fix]
//   rn2native lint [swift|kotlin ...] --slow     (Android Lint, SwiftLint's analyzer rules; rn2native ci's pr tier)
//   rn2native lint swift --sweep                 (Periphery dead code; the drift sweeps)
//
// --changed lints only files changed since the merge base with origin/main (committed or not).
// --fix rewrites files with the formatters instead of reporting.
// Prints one rn2native-result/1 object (tooling-contract.md §1): exit 0 PASS, 1 FAIL (findings),
// 4 BLOCKED (a tool is missing; the message says how to install it), 64 usage.
//
// Generated code is never linted: change shared/ and regenerate instead (AGENTS.md).

import { androidAppPackage, appIdentity, generatedDataPaths } from "../app.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import { ROOT, tool } from "../home.ts";


export type Finding = { id: "lint"; tool: string; rule: string; message: string; file: string; line: number; column?: number };
type Language = "swift" | "kotlin";

/** Paths no tool lints: generated code and build output. */
export const EXCLUDED = [
  /^ios\/Modules\/Sources\/[^/]+\/Generated\//,
  /^ios\/Generated\//,
  /(^|\/)\.build\//,
  /(^|\/)build\//,
  /^android\/.*\/generated\//,
];

const SOURCES: Record<Language, RegExp> = {
  swift: /^ios\/.*\.swift$/,
  kotlin: /^android\/.*\.kts?$/,
};

type Tool = {
  name: string;
  language: Language;
  /** Narrows the language's files, e.g. to feature modules. */
  only?: RegExp;
  /** Null when installed (fetching what it can); otherwise how to install it. */
  missing: () => Promise<string | null> | string | null;
  lint: (files: string[]) => Finding[];
  fix: (files: string[]) => void;
  /**
   * Tools that need a build run only on request (#11), over the whole tree: "slow" with --slow (rn2native ci's
   * pr tier), "sweep" with --sweep (the drift sweeps). Others run by default, on push too.
   */
  stage?: "slow" | "sweep";
};

const run = (command: string, args: string[]) => spawnSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// --- swift-format ------------------------------------------------------------------------
// Ships with the Swift toolchain (Xcode on macOS, the swift image on Linux): nothing to pin.

const SWIFT_FORMAT_CONFIG = join(ROOT, ".swift-format");

/** `path:line:col: error: [Rule] message`, as `swift format lint` prints. */
export const parseSwiftFormat = (output: string): Finding[] =>
  output
    .split("\n")
    .map((line) => line.match(/^(.+?):(\d+):(\d+): (?:error|warning): \[([^\]]+)\] (.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map(([, file, line, column, rule, message]) => ({
      id: "lint",
      tool: "swift-format",
      rule,
      message,
      file: relative(ROOT, resolve(ROOT, file)),
      line: Number(line),
      column: Number(column),
    }));

const swiftFormat: Tool = {
  name: "swift-format",
  language: "swift",
  missing: () => (run("swift", ["format", "--version"]).status === 0 ? null : "swift-format not found: install Xcode (macOS) or a Swift 6 toolchain (Linux)."),
  lint: (files) => {
    const result = run("swift", ["format", "lint", "--strict", "--parallel", "--configuration", SWIFT_FORMAT_CONFIG, ...files]);
    const findings = parseSwiftFormat(`${result.stdout}${result.stderr}`);
    if (result.status !== 0 && findings.length === 0) throw new Error(`swift format lint failed: ${result.stderr.trim()}`);
    return findings;
  },
  fix: (files) => {
    run("swift", ["format", "format", "--in-place", "--parallel", "--configuration", SWIFT_FORMAT_CONFIG, ...files]);
  },
};

// --- ktlint ------------------------------------------------------------------------------
// Pinned in mise.toml; settings in .editorconfig. The Compose rules (mrmans0n/compose-rules)
// are a ruleset jar, not a mise tool: pinned here by version and SHA-256, fetched once into
// the user cache and verified on every run.

export const COMPOSE_RULES = {
  version: "0.6.8",
  url: "https://github.com/mrmans0n/compose-rules/releases/download/v0.6.8/ktlint-compose-0.6.8-all.jar",
  sha256: "a25378ec616add11d2b279a87f54ccffefea87917da13773ff753386d30c22e5",
};

const cacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "rn2native");
const composeRulesJar = () => join(cacheDir(), `ktlint-compose-${COMPOSE_RULES.version}-all.jar`);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The verified Compose rules jar, downloaded if needed. Returns null when that fails. */
const ensureComposeRules = async (): Promise<string | null> => {
  const jar = composeRulesJar();
  if (existsSync(jar) && sha256(readFileSync(jar)) === COMPOSE_RULES.sha256) return jar;
  try {
    const response = await fetch(COMPOSE_RULES.url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (sha256(bytes) !== COMPOSE_RULES.sha256) return null;
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(`${jar}.part`, bytes);
    renameSync(`${jar}.part`, jar);
    return jar;
  } catch {
    return null;
  }
};

/** ktlint from mise when it's set up, else from PATH. */
const ktlintCommand = (): string[] | null => {
  if (run("mise", ["which", "ktlint"]).status === 0) return ["mise", "exec", "--", "ktlint"];
  if (run("ktlint", ["--version"]).status === 0) return ["ktlint"];
  return null;
};

/** ktlint's `--reporter=json`: [{ file, errors: [{ line, column, message, rule }] }]. Log lines before it are skipped. */
export const parseKtlint = (output: string): Finding[] => {
  const start = output.search(/^\[/m);
  const files = JSON.parse(start < 0 ? "[]" : output.slice(start)) as Array<{ file: string; errors: Array<{ line: number; column: number; message: string; rule: string }> }>;
  return files.flatMap(({ file, errors }) =>
    errors.map((error) => ({
      id: "lint" as const,
      tool: "ktlint",
      rule: error.rule,
      message: error.message,
      file: relative(ROOT, resolve(ROOT, file)),
      line: error.line,
      column: error.column,
    })),
  );
};

const ktlint: Tool = {
  name: "ktlint",
  language: "kotlin",
  missing: async () => {
    if (!ktlintCommand()) return "ktlint not found: install mise (brew install mise), then run `mise install` in the repo root.";
    if (!(await ensureComposeRules()))
      return `Compose rules ${COMPOSE_RULES.version} could not be fetched or failed their checksum: check the network, or put ${COMPOSE_RULES.url} at ${composeRulesJar()}.`;
    return null;
  },
  lint: (files) => {
    const [command, ...prefix] = ktlintCommand()!;
    const result = run(command, [...prefix, "-R", composeRulesJar(), "--log-level=error", "--reporter=json", "--relative", ...files]);
    if (result.status !== 0 && !/^\[/m.test(result.stdout)) throw new Error(`ktlint failed: ${`${result.stdout}${result.stderr}`.trim()}`);
    return parseKtlint(result.stdout);
  },
  fix: (files) => {
    const [command, ...prefix] = ktlintCommand()!;
    run(command, [...prefix, "-R", composeRulesJar(), "--format", "--relative", ...files]);
  },
};

// --- SwiftLint (architecture rules, IOS-ARCH) ---------------------------------------------
// Pinned in mise.toml; only the custom rules in .swiftlint.yml run, on feature modules.

/** SwiftLint's `--reporter json`: [{ file, line, character, reason, rule_id }]; the reason starts with the rule ID. */
export const parseSwiftLint = (json: string): Finding[] =>
  (JSON.parse(json.trim() || "[]") as Array<{ file: string; line: number; character: number | null; reason: string; rule_id: string }>).map(
    (violation) => ({
      id: "lint",
      tool: "swiftlint",
      rule: violation.reason.match(/^(IOS-ARCH-\d+)/)?.[1] ?? violation.rule_id,
      message: violation.reason.replace(/^IOS-ARCH-\d+: /, ""),
      file: relative(ROOT, resolve(ROOT, violation.file)),
      line: violation.line,
      ...(violation.character ? { column: violation.character } : {}),
    }),
  );

const swiftLint: Tool = {
  name: "swiftlint",
  language: "swift",
  only: /^ios\/Modules\/Sources\/Features\//,
  missing: () => (run("mise", ["which", "swiftlint"]).status === 0 ? null : "swiftlint not found: install mise (brew install mise), then run `mise install` in the repo root."),
  lint: (files) => {
    const result = run("mise", ["exec", "--", "swiftlint", "lint", "--strict", "--quiet", "--config", join(ROOT, ".swiftlint.yml"), "--reporter", "json", ...files]);
    if (result.status !== 0 && !result.stdout.trim().startsWith("[")) throw new Error(`swiftlint failed: ${result.stderr.trim()}`);
    return parseSwiftLint(result.stdout);
  },
  fix: () => {},
};

// --- Konsist (architecture rules, AND-ARCH) -----------------------------------------------
// android/app/src/test/.../ArchitectureTest.kt, run through Gradle; each violation is one line of
// an assertion message: `AND-ARCH-nnn <path>:<line> <problem>`.

/** Konsist's JUnit report: the app module's ArchitectureTest, in its package. */
const konsistResults = () => join(ROOT, `android/app/build/test-results/testDebugUnitTest/TEST-${androidAppPackage()}.ArchitectureTest.xml`);

const unescapeXml = (text: string) =>
  text.replace(/&#10;/g, "\n").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Violations from the JUnit XML report's failure messages. */
export const parseKonsist = (xml: string): Finding[] =>
  [...xml.matchAll(/<failure message="([^"]*)"/g)]
    .flatMap((match) => unescapeXml(match[1]).split("\n"))
    .map((line) => line.replace(/^java\.lang\.AssertionError: /, "").match(/^(AND-ARCH-\d+) (\S+):(\d+) (.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map(([, rule, file, line, message]) => ({ id: "lint", tool: "konsist", rule, message, file, line: Number(line) }));

const konsist: Tool = {
  name: "konsist",
  language: "kotlin",
  missing: () => (run("java", ["-version"]).status === 0 ? null : "java not found: install JDK 17 (brew install openjdk@17)."),
  lint: () => {
    rmSync(konsistResults(), { force: true });
    const result = spawnSync("./gradlew", ["-q", ":app:testDebugUnitTest", "--tests", "*ArchitectureTest"], {
      cwd: join(ROOT, "android"),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const findings = existsSync(konsistResults()) ? parseKonsist(readFileSync(konsistResults(), "utf8")) : [];
    if (result.status !== 0 && findings.length === 0) throw new Error(`Konsist tests failed to run: ${`${result.stdout}${result.stderr}`.trim().slice(-2000)}`);
    return findings;
  },
  fix: () => {},
};

// --- Android Lint (slow, #11) ---------------------------------------------------------------
// Every module's lintDebug, warnings as errors with Slack's Compose rules (android/build.gradle.kts,
// android/lint.xml). Findings come from each module's XML report.

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

/** Errors and warnings from a lint-results XML report; hints and informational notes aren't findings. */
export const parseAndroidLint = (xml: string): Finding[] =>
  [...xml.matchAll(/<issue\b([^>]*)>([\s\S]*?)<\/issue>/g)].flatMap(([, head, body]) => {
    const severity = attr(head, "severity") ?? "";
    if (!["Fatal", "Error", "Warning"].includes(severity)) return [];
    const location = body.match(/<location\b[^>]*>/)?.[0] ?? "";
    const file = attr(location, "file") ?? "";
    return [
      {
        id: "lint" as const,
        tool: "android-lint",
        rule: attr(head, "id") ?? "",
        message: unescapeXml(attr(head, "message") ?? ""),
        file: file.startsWith(ROOT) ? relative(ROOT, file) : file,
        line: Number(attr(location, "line") ?? 0),
      },
    ];
  });

const lintReports = (dir: string): string[] =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === "src" || entry.name.startsWith(".") ? [] : lintReports(path);
        return entry.name === "lint-results-debug.xml" && path.includes("/build/reports/") ? [path] : [];
      });

const androidLint: Tool = {
  name: "android-lint",
  language: "kotlin",
  stage: "slow",
  missing: () => (run("java", ["-version"]).status === 0 ? null : "java not found: install JDK 17 (brew install openjdk@17)."),
  lint: () => {
    const android = join(ROOT, "android");
    for (const report of lintReports(android)) rmSync(report, { force: true });
    const result = spawnSync("./gradlew", ["--console=plain", "-q", "--continue", "lintDebug"], { cwd: android, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const findings = lintReports(android).flatMap((report) => parseAndroidLint(readFileSync(report, "utf8")));
    if (result.status !== 0 && findings.length === 0) throw new Error(`Android Lint failed to run: ${`${result.stdout}${result.stderr}`.trim().slice(-2000)}`);
    return findings;
  },
  fix: () => {},
};

// --- SwiftLint analyzer and Periphery (#11) -------------------------------------------------
// Both read one clean Debug build of the app (ios/build/analyze): the analyzer its compiler log,
// Periphery its index store. The analyzer (.swiftlint-analyze.yml: unused imports and declarations)
// is "slow", run in CI; Periphery (dead code across modules) is "sweep", run by the drift sweeps.

const ANALYZE = join(ROOT, "ios/build/analyze");
const ANALYZE_LOG = join(ANALYZE, "xcodebuild.log");
let analyzeBuilt = false;

const analyzeBuild = () => {
  if (analyzeBuilt) return;
  const assets = run(tool("gen"), ["assets", "ios", "ios/Generated"]);
  if (assets.status !== 0) throw new Error(`rn2native gen assets failed: ${`${assets.stdout}${assets.stderr}`.trim().slice(-2000)}`);
  mkdirSync(ANALYZE, { recursive: true });
  const project = ["-project", appIdentity().ios.project, "-scheme", appIdentity().ios.scheme, "-configuration", "Debug"];
  const result = run("xcodebuild", [...project, "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", "ios/build/analyze", "CODE_SIGNING_ALLOWED=NO", "clean", "build"]);
  writeFileSync(ANALYZE_LOG, `${result.stdout}${result.stderr}`);
  if (result.status !== 0) throw new Error(`the analysis build failed (${relative(ROOT, ANALYZE_LOG)}): ${result.stdout.trim().slice(-2000)}`);
  analyzeBuilt = true;
};

const swiftLintAnalyze: Tool = {
  name: "swiftlint-analyze",
  language: "swift",
  stage: "slow",
  missing: swiftLint.missing,
  lint: (files) => {
    analyzeBuild();
    const args = ["exec", "--", "swiftlint", "analyze", "--strict", "--quiet", "--config", join(ROOT, ".swiftlint-analyze.yml"), "--compiler-log-path", ANALYZE_LOG];
    const result = run("mise", [...args, "--reporter", "json", ...files]);
    if (result.status !== 0 && !result.stdout.trim().startsWith("[")) throw new Error(`swiftlint analyze failed: ${result.stderr.trim()}`);
    return parseSwiftLint(result.stdout).map((finding) => ({ ...finding, tool: "swiftlint-analyze" }));
  },
  fix: () => {},
};

type PeripheryResult = { kind: string; name: string; hints: string[]; location: string };

/** Periphery's `--format json --relative-results`: location is `path:line:column`. */
export const parsePeriphery = (json: string): Finding[] =>
  (JSON.parse(json.trim() || "[]") as PeripheryResult[]).map((result) => {
    const [, file, line, column] = result.location.match(/^(.*):(\d+):(\d+)$/) ?? [, result.location, "0", "0"];
    return {
      id: "lint" as const,
      tool: "periphery",
      rule: result.hints.join(",") || "unused",
      message: `${result.kind} ${result.name}: ${result.hints.join(", ") || "unused"}`,
      file: String(file),
      line: Number(line),
      ...(Number(column) ? { column: Number(column) } : {}),
    };
  });

const periphery: Tool = {
  name: "periphery",
  language: "swift",
  stage: "sweep",
  missing: () => (run("mise", ["which", "periphery"]).status === 0 ? null : "periphery not found: install mise (brew install mise), then run `mise install` in the repo root."),
  lint: (files) => {
    analyzeBuild();
    // Public API counts as used: shared modules are built ahead of the features that will call them.
    const result = run("mise", [
      "exec", "--", "periphery", "scan", "--quiet", "--project", appIdentity().ios.project, "--schemes", appIdentity().ios.scheme,
      "--index-store-path", join(ANALYZE, "Index.noindex/DataStore"), "--retain-public", "--format", "json", "--relative-results",
    ]);
    if (result.status !== 0) throw new Error(`periphery failed: ${`${result.stderr}`.trim().slice(-2000)}`);
    const linted = new Set(files);
    return parsePeriphery(result.stdout).filter((finding) => linted.has(finding.file));
  },
  fix: () => {},
};

export const TOOLS: Tool[] = [swiftFormat, swiftLint, ktlint, konsist, androidLint, swiftLintAnalyze, periphery];

// --- Files -------------------------------------------------------------------------------

const git = (...args: string[]) => run("git", args).stdout.split("\n").filter(Boolean);

export const lintable = (files: string[], language: Language): string[] =>
  files.filter((file) => SOURCES[language].test(file) && ![...EXCLUDED, ...generatedDataPaths()].some((pattern) => pattern.test(file)) && existsSync(join(ROOT, file))).sort();

const changedFiles = (): string[] => {
  const base = run("git", ["merge-base", "HEAD", "origin/main"]).stdout.trim() || run("git", ["merge-base", "HEAD", "main"]).stdout.trim();
  return [
    ...new Set([
      ...(base ? git("diff", "--name-only", "--diff-filter=ACMR", base, "HEAD") : []),
      ...git("diff", "--name-only", "--diff-filter=ACMR", "HEAD"),
      ...git("ls-files", "--others", "--exclude-standard"),
    ]),
  ];
};

// --- CLI ---------------------------------------------------------------------------------

const MAX_FAILURES = 20;

if (import.meta.main) {
  const args = process.argv.slice(2);
  const print = (status: string, failures: object[], data: object, exit: number): never => {
    console.log(
      JSON.stringify(
        { schema: "rn2native-result/1", command: "lint", status, failures: failures.slice(0, MAX_FAILURES), failures_total: failures.length, artifacts: null, data },
        null,
        2,
      ),
    );
    process.exit(exit);
  };
  const usage = "rn2native lint [swift|kotlin ...] [--changed] [--fix] | rn2native lint [swift|kotlin ...] --slow|--sweep";
  const unknown = args.filter((arg) => !["swift", "kotlin", "--changed", "--fix", "--slow", "--sweep"].includes(arg));
  if (unknown.length) print("INVALID", [{ id: "usage", message: `${usage} (unknown: ${unknown.join(" ")})` }], {}, 64);

  const languages = (["swift", "kotlin"] as const).filter((language) => args.includes(language));
  // A lane of `rn2native run --parallel` (RN2NATIVE_LANE) lints its own platform only: the other lane's work in the
  // shared worktree is in progress, and isn't this lane's to fix.
  const lane = process.env.RN2NATIVE_LANE === "ios" ? "swift" : process.env.RN2NATIVE_LANE === "android" ? "kotlin" : null;
  const selected = languages.length ? languages : lane ? [lane as Language] : (["swift", "kotlin"] as Language[]);
  // Everything git knows or would add: tracked files plus untracked ones that aren't ignored.
  const candidates = args.includes("--changed") ? changedFiles() : git("ls-files", "--cached", "--others", "--exclude-standard");

  const findings: Finding[] = [];
  const checked: Record<string, number> = {};
  // --slow and --sweep run only that stage's tools (a build, minutes), over the whole tree.
  const stage = args.includes("--sweep") ? "sweep" : args.includes("--slow") ? "slow" : undefined;
  if (stage && (args.includes("--changed") || args.includes("--fix"))) print("INVALID", [{ id: "usage", message: usage }], {}, 64);
  for (const tool of TOOLS.filter((t) => selected.includes(t.language) && t.stage === stage)) {
    const files = lintable(candidates, tool.language).filter((file) => !tool.only || tool.only.test(file));
    checked[tool.name] = files.length;
    if (!files.length) continue;
    const missing = await tool.missing();
    if (missing) print("BLOCKED", [{ id: "tool-missing", message: missing }], { checked }, 4);
    if (args.includes("--fix")) tool.fix(files);
    else findings.push(...tool.lint(files));
  }
  print(findings.length ? "FAIL" : "PASS", findings, { checked, fixed: args.includes("--fix") }, findings.length ? 1 : 0);
}
