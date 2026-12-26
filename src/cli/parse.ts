// Turns build and test output into rn2native-result failures. Shared by `scaffold verify`, `feature render`
// and (later) the integrity and behavior gates.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { Failure } from "./result.ts";
import { ROOT } from "./util.ts";

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g, "");
/** A path relative to its checkout: the main one, or a feature worktree in .worktrees/<feature>/. */
export const repoPath = (path: string) => {
  if (!path.startsWith("/")) return path;
  const worktree = path.match(/\/\.worktrees\/[^/]+\/(.*)$/);
  return worktree ? worktree[1] : relative(ROOT, path);
};

/** swiftc diagnostics: `/abs/File.swift:51:19: error: message`, once per error. */
export const parseSwiftCompile = (output: string): Failure[] => {
  const seen = new Set<string>();
  return stripAnsi(output)
    .split("\n")
    .map((line) => line.match(/^(\/[^:\s]+\.swift):(\d+):(\d+): error: (.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .filter(([whole]) => !seen.has(whole) && seen.add(whole))
    .map(([, file, line, column, message]) => ({ id: "build-failed", message, file: repoPath(file), line: Number(line), column: Number(column) }));
};

/** Kotlin compiler: `e: file:///abs/File.kt:12:5 message`. The -Werror summary line has no location and is skipped. */
export const parseKotlinCompile = (output: string): Failure[] =>
  output
    .split("\n")
    .map((line) => line.match(/^e: file:\/\/(\/[^:]+\.kts?):(\d+):(\d+) (.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, file, line, column, message]) => ({ id: "build-failed", message, file: repoPath(file), line: Number(line), column: Number(column) }));

/** Swift Testing: `✘ Test name() recorded an issue at File.swift:14:9: Expectation failed: …`. The file is resolved under `testsDir`. */
export const parseSwiftTesting = (output: string, testsDir = join(ROOT, "ios/Modules/Tests")): Failure[] =>
  stripAnsi(output)
    .split("\n")
    .map((line) => line.match(/✘ Test (\S+?)\(\) recorded an issue at ([^:]+):(\d+):(\d+): (.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, test, file, line, , message]) => ({ id: "test-failed", message: `${test}: ${message}`, test, file: findFile(testsDir, file) ?? file, line: Number(line) }));

/** XCTest: `/abs/File.swift:18: error: -[Suite test] : XCTAssertEqual failed: …`. */
export const parseXCTest = (output: string): Failure[] =>
  stripAnsi(output)
    .split("\n")
    .map((line) => line.match(/^(\/[^:]+\.swift):(\d+): error: -\[\S+ (\S+)\] : (.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, file, line, test, message]) => ({ id: "test-failed", message: `${test}: ${message}`, test, file: repoPath(file), line: Number(line) }));

const unescapeXml = (text: string) =>
  text.replace(/&#10;/g, "\n").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Gradle's JUnit XML: one failure per failing testcase; the file and line come from the first stack frame in that class. */
export const parseJUnitXml = (xml: string, artifact?: string): Failure[] =>
  [...xml.matchAll(/<testcase name="([^"]*)" classname="([^"]*)"[^>]*>\s*<failure message="([^"]*)"[^>]*>([^<]*)/g)].map(([, test, className, message, body]) => {
    const simple = className.split(".").pop()!;
    const frame = unescapeXml(body).match(new RegExp(`at ${className.replace(/\./g, "\\.")}[.$][^(]*\\((${simple}\\.kt):(\\d+)\\)`));
    return {
      id: "test-failed",
      message: `${test}: ${unescapeXml(message).split("\n")[0]}`,
      test,
      ...(frame ? { file: frame[1], line: Number(frame[2]) } : {}),
      ...(artifact ? { artifact } : {}),
    };
  });

/** Every JUnit XML report under `dir` (Gradle's test-results), parsed. */
export const junitFailures = (dir: string): Failure[] => {
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".xml"));
  } catch {
    return [];
  }
  return files.flatMap((name) => parseJUnitXml(readFileSync(join(dir, name), "utf8"), relative(ROOT, join(dir, name))));
};

const findFile = (dir: string, name: string): string | undefined => {
  for (const entry of safeList(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      const found = findFile(path, name);
      if (found) return found;
    } else if (entry === name) return repoPath(path);
  }
  return undefined;
};

const safeList = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

export type Outcome = { name: string; passed: boolean };

/** Swift Testing's per-test results: `✔ Test name() passed …` / `✘ Test name() failed …`. */
export const swiftTestingOutcomes = (output: string): Outcome[] =>
  stripAnsi(output)
    .split("\n")
    .map((line) => line.match(/^(✔|✘) Test (\S+?)\(\) (passed|failed)/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, , name, verdict]) => ({ name, passed: verdict === "passed" }));

/** XCTest's per-test results: `Test Case '-[Suite name]' passed|failed`. */
export const xctestOutcomes = (output: string): Outcome[] =>
  stripAnsi(output)
    .split("\n")
    .map((line) => line.match(/^Test Case '-\[\S+ (\S+)\]' (passed|failed)/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, name, verdict]) => ({ name, passed: verdict === "passed" }));

/** JUnit XML per-test results; skipped tests are left out. */
export const junitOutcomes = (xml: string): Outcome[] =>
  [...xml.matchAll(/<testcase name="([^"]*)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)]
    .filter(([, , , body]) => !/<skipped/.test(body ?? ""))
    .map(([, name, , body]) => ({ name: unescapeXml(name), passed: !/<(failure|error)\b/.test(body ?? "") }));

/** Test function names declared in Swift (`@Test func name(`, `func testName(`) or Kotlin (`@Test fun name(`) source. */
export const declaredTests = (source: string): string[] => [
  ...[...source.matchAll(/@Test(?:\([^)]*\))?\s+(?:@\w+\s+)*(?:func|fun)\s+`?([\w ]+?)`?\s*\(/g)].map((m) => m[1]),
  ...[...source.matchAll(/^\s*func (test\w+)\s*\(/gm)].map((m) => m[1]),
];
