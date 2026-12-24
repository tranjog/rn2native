// node --test "tooling/linters/*.test.ts"  (a directory argument fails on Node 24)
import assert from "node:assert/strict";
import { test } from "node:test";

import { join, resolve } from "node:path";
import { lintable, parseAndroidLint, parseKonsist, parseKtlint, parsePeriphery, parseSwiftFormat, parseSwiftLint } from "./lint.ts";

test("generated code and build output are never linted", () => {
  const files = [
    "ios/App/MobilityManualApp.swift",
    "ios/Modules/Sources/Core/Generated/MMStrings.swift",
    "ios/Modules/Sources/MMGraphQL/Schema/SchemaMetadata.graphql.swift",
    "ios/Modules/.build/checkouts/x.swift",
    "ios/Generated/Media/x.swift",
    "tooling/apollo-ios/Sources/main.swift",
  ];
  assert.deepEqual(lintable(files, "swift"), ["ios/App/MobilityManualApp.swift"]);
  const kotlin = [
    "android/app/src/main/kotlin/com/mobilitymanual/mobility/MainActivity.kt",
    "android/core/src/main/kotlin/com/mobilitymanual/core/generated/TestTags.kt",
    "android/app/build/generated/source/x.kt",
    "android/build.gradle.kts",
  ];
  assert.deepEqual(lintable(kotlin, "kotlin"), ["android/app/src/main/kotlin/com/mobilitymanual/mobility/MainActivity.kt", "android/build.gradle.kts"]);
});

test("swift-format findings name the rule, file and position", () => {
  const output = [
    "ios/App/MobilityManualApp.swift:7:1: error: [Indentation] unindent by 2 spaces",
    "warning: something unrelated",
    "ios/Modules/Package.swift:20:89: warning: [TrailingComma] remove trailing comma",
  ].join("\n");
  assert.deepEqual(
    parseSwiftFormat(output).map((f) => [f.file, f.line, f.column, f.rule]),
    [
      ["ios/App/MobilityManualApp.swift", 7, 1, "Indentation"],
      ["ios/Modules/Package.swift", 20, 89, "TrailingComma"],
    ],
  );
});

test("ktlint's JSON report becomes findings", () => {
  const json = JSON.stringify([
    { file: "android/build.gradle.kts", errors: [{ line: 3, column: 5, message: "Unexpected blank line", rule: "standard:no-blank-line" }] },
    { file: "android/app/x.kt", errors: [] },
  ]);
  assert.deepEqual(parseKtlint(json), [
    { id: "lint", tool: "ktlint", rule: "standard:no-blank-line", message: "Unexpected blank line", file: "android/build.gradle.kts", line: 3, column: 5 },
  ]);
  assert.deepEqual(parseKtlint(""), []);
  const logged = `16:52:11.295 [main] WARN KtlintCommandLine -- Lint has found errors than can be autocorrected\n${json}`;
  assert.equal(parseKtlint(logged).length, 1, "a log line before the report is skipped");
});

test("SwiftLint violations carry their IOS-ARCH rule", () => {
  const json = JSON.stringify([
    { file: "ios/Modules/Sources/Features/TodayIndex/TodayIndexScreen.swift", line: 12, character: 9, reason: "IOS-ARCH-006: user-facing copy comes from MMStrings", rule_id: "ios_arch_006_copy_from_strings", severity: "Error" },
  ]);
  assert.deepEqual(parseSwiftLint(json), [
    { id: "lint", tool: "swiftlint", rule: "IOS-ARCH-006", message: "user-facing copy comes from MMStrings", file: "ios/Modules/Sources/Features/TodayIndex/TodayIndexScreen.swift", line: 12, column: 9 },
  ]);
  assert.deepEqual(parseSwiftLint("[\n\n]"), []);
});

test("Konsist failures become one finding per violation line", () => {
  const xml = `<testcase name="noLiteralsOrAmbientDependencies"><failure message="java.lang.AssertionError: AND-ARCH-004 android/feature/a/src/main/kotlin/A.kt:18 reach the clock directly&#10;AND-ARCH-006 android/feature/a/src/main/kotlin/A.kt:19 copy from R.string, not &quot;literals&quot;" type="java.lang.AssertionError">`;
  assert.deepEqual(
    parseKonsist(xml).map((f) => [f.rule, f.file, f.line, f.message]),
    [
      ["AND-ARCH-004", "android/feature/a/src/main/kotlin/A.kt", 18, "reach the clock directly"],
      ["AND-ARCH-006", "android/feature/a/src/main/kotlin/A.kt", 19, 'copy from R.string, not "literals"'],
    ],
  );
});

test("Android Lint's XML report: errors and warnings are findings, hints aren't", () => {
  const root = resolve(import.meta.dirname, "../..");
  const file = join(root, "android/app/src/main/kotlin/A.kt");
  const xml = `<issues format="6">
    <issue id="NewApi" severity="Error" message="Call requires API level 26 &quot;x&quot;" category="Correctness">
        <location file="${file}" line="17" column="9"/>
    </issue>
    <issue id="ComposeReadOnlyComposable" severity="Hint" message="Could be read-only">
        <location file="${file}" line="3"/>
    </issue>
    <issue id="UnusedResources" severity="Warning" message="Unused">
        <location file="/elsewhere/res.xml" line="2"/>
    </issue>
</issues>`;
  assert.deepEqual(
    parseAndroidLint(xml).map((f) => [f.tool, f.rule, f.file, f.line, f.message]),
    [
      ["android-lint", "NewApi", "android/app/src/main/kotlin/A.kt", 17, 'Call requires API level 26 "x"'],
      ["android-lint", "UnusedResources", "/elsewhere/res.xml", 2, "Unused"],
    ],
  );
});

test("Periphery's JSON: one finding per declaration, at its relative location", () => {
  const json = JSON.stringify([
    { kind: "var.instance", name: "probe", hints: ["assignOnlyProperty"], location: "ios/App/MobilityManualApp.swift:28:21" },
    { kind: "function.method.instance", name: "goBack()", hints: [], location: "ios/Modules/Sources/Core/AppRoute.swift:20:10" },
  ]);
  assert.deepEqual(
    parsePeriphery(json).map((f) => [f.rule, f.file, f.line, f.column, f.message]),
    [
      ["assignOnlyProperty", "ios/App/MobilityManualApp.swift", 28, 21, "var.instance probe: assignOnlyProperty"],
      ["unused", "ios/Modules/Sources/Core/AppRoute.swift", 20, 10, "function.method.instance goBack(): unused"],
    ],
  );
});
