// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findSecrets, publicValues, redact } from "./account.ts";
import { type AgentsConfig, agentRun, isPlaceholder, resolve } from "./agent.ts";
import { doctor, misePins, satisfies } from "./doctor.ts";
import { conflictMessage, parseStates, settlePackage, settleRegistry } from "./feature.ts";
import { HANDOFF_ENV } from "./handoff.ts";
import { main, usageFor } from "./main.ts";
import { parseJUnitXml, parseKotlinCompile, parseSwiftCompile, parseSwiftTesting, parseXCTest } from "./parse.ts";
import { MAX_FAILURES, Stop, UsageError, result } from "./result.ts";
import { failureKey } from "./gate.ts";
import { newFailure, noProgress, parseArgs } from "./util.ts";

const agents: AgentsConfig = {
  schema: "rn2native-agents/1",
  harness: { command: ["pi", "--model", "{model}", "--skill", "{skill}", "--tools", "{tools}", "--print", "--", "{prompt}"] },
  tools: { write: "read,bash,edit,write", "read-only": "read,grep,find,ls" },
  roles: {
    worker: { model: "openrouter/deepseek/deepseek-v4.1-flash", tools: "write" },
    reviewer: { model: "openrouter/z-ai/glm-5.3-flash", tools: "read-only" },
    unset: { model: "<model>", tools: "write" },
    vision: { transport: "openrouter-chat", model: "google/gemini-3.5-flash" },
  },
  skills: { "port-implement": "worker", "port-review": "reviewer", "port-plan": "unset" },
};

test("rn2native-result/1 caps failures at 20 and keeps the full count", () => {
  const failures = Array.from({ length: 25 }, (_, i) => ({ id: "x", message: String(i) }));
  const r = result("gate", "FAIL", failures, {}, { run_id: "r1", gate: "behavior", artifacts: "evidence/x" });
  assert.equal(r.failures.length, MAX_FAILURES);
  assert.equal(r.failures_total, 25);
  assert.deepEqual(Object.keys(r), ["schema", "command", "status", "run_id", "gate", "failures", "failures_total", "artifacts", "data"]);
});

test("the dispatcher maps usage errors to 64 and planned commands to BLOCKED", () => {
  assert.equal(main([]).exit, 64);
  assert.equal(main(["nonsense"]).output.status, "INVALID");
  assert.equal(main(["visual", "run"]).exit, 64);
  const planned = main(["nightly"]);
  assert.deepEqual([planned.exit, planned.output.status, planned.output.failures[0].id], [4, "BLOCKED", "not-implemented"]);
  assert.equal(main(["scaffold", "apply", "feature"]).exit, 64);
  assert.equal(main(["feature", "render", "timeline.index", "--platform", "web"]).exit, 64);
  assert.equal(main(["scaffold", "list"]).output.status, "PASS");
});

test("options, flags and positionals parse; unknown options are usage errors", () => {
  assert.deepEqual(parseArgs(["a", "--platform", "ios", "--record", "b"], ["platform"], ["record"]), {
    options: { platform: "ios" },
    flags: new Set(["record"]),
    positional: ["a", "b"],
  });
  assert.throws(() => parseArgs(["--nope", "x"], ["platform"]), UsageError);
  assert.throws(() => parseArgs(["--platform"], ["platform"]), UsageError);
});

test("roles resolve from the skill, placeholders and unmapped skills are BLOCKED", () => {
  const port = resolve(agents, "port-implement", undefined, "go");
  assert.deepEqual([port.role, port.adapter, port.model, port.provider, port.tools], ["worker", "harness", "openrouter/deepseek/deepseek-v4.1-flash", "openrouter", "write"]);
  assert.ok(port.command.at(-1) === "go" && port.command.some((part) => part.endsWith("skills/port-implement")) && port.command.includes("read,bash,edit,write"));
  const review = resolve(agents, "port-implement", "reviewer", "go");
  assert.ok(review.tools === "read-only" && review.command.includes("read,grep,find,ls"), "--role overrides the skill's role");
  const blocked = (skill: string) => {
    try {
      resolve(agents, skill, undefined, "go");
    } catch (error) {
      return error instanceof Stop ? error.failure.id : "other";
    }
    return "none";
  };
  assert.equal(blocked("port-plan"), "role-unset");
  assert.equal(blocked("rn2native-unknown"), "skill-unmapped");
  assert.throws(() => resolve(agents, "port-implement", "vision", "go"), UsageError);
  assert.ok(isPlaceholder("") && isPlaceholder("<model>") && isPlaceholder("TODO") && !isPlaceholder("openrouter/x"));
});

test("prompts with secrets are found before anything is sent", () => {
  assert.deepEqual(findSecrets("plan timeline.index skeleton"), []);
  assert.deepEqual(findSecrets("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIzNDgyMCJ9abc.c2lnbmF0dXJlc2lnbmF0dXJl"), ["jwt"]);
  assert.deepEqual(findSecrets('storePassword "hunter22"'), ["password-assignment"]);
  assert.deepEqual(findSecrets('let password = "hunter22"'), ["password-assignment"]);
  assert.deepEqual(findSecrets("MYAPP_KEY_PASSWORD=hunter22"), []);
  assert.deepEqual(findSecrets("keyPassword=hunter22"), ["password-assignment"]);
  // Code that handles a password isn't one (KeychainBiometricLogin.swift).
  assert.deepEqual(findSecrets("let password = String(data: data, encoding: .utf8)"), []);
  assert.deepEqual(findSecrets("public init(email: String, password: String)"), []);
  assert.deepEqual(findSecrets("StoredLogin(email: account, password: password)"), []);
  assert.deepEqual(findSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"), ["bearer-token"]);
  assert.deepEqual(findSecrets("log in as someone@example.com", ["someone@example.com"]), ["test-account"]);
});

test("rn2native agent run starts the harness with the role's model and records the run", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-agents-"));
  const config = join(dir, "agents.json");
  // A stand-in harness: prints its arguments instead of calling a model.
  writeFileSync(config, JSON.stringify({ ...agents, harness: { command: ["echo", "{model}", "{tools}", "/skill:{name} {prompt}"] } }));
  process.env.RN2NATIVE_AGENTS_CONFIG = config;
  try {
    const ok = agentRun(["--skill", "port-review", "--prompt", "review the packet"]);
    assert.equal(ok.status, "PASS");
    assert.equal(ok.data.output, "openrouter/z-ai/glm-5.3-flash read,grep,find,ls /skill:port-review review the packet", "the skill is invoked by name, not left to the model");
    assert.deepEqual([ok.data.role, ok.data.provider], ["reviewer", "openrouter"]);
    assert.ok(ok.artifacts?.startsWith("evidence/agent/"));
    assert.throws(() => agentRun(["--skill", "port-review", "--prompt", "password=hunter22"]), (e) => e instanceof Stop && e.failure.id === "redaction");
    writeFileSync(config, JSON.stringify({ ...agents, harness: { command: ["rn2native-no-such-harness", "{prompt}"] } }));
    const missing = agentRun(["--skill", "port-review", "--prompt", "x"]);
    assert.deepEqual([missing.status, missing.failures[0].id], ["INFRA", "harness-missing"]);
  } finally {
    delete process.env.RN2NATIVE_AGENTS_CONFIG;
  }
});

test("no_progress turns true after two cycles without a lower failure count", () => {
  assert.equal(noProgress([3], 2), false);
  assert.equal(noProgress([3, 3], 2), false);
  assert.equal(noProgress([3, 3, 3], 2), true);
  assert.equal(noProgress([3, 2, 4], 2), false, "the last two include a lower count than the best before them");
  assert.equal(noProgress([5, 3, 2, 2], 2), false);
  assert.equal(noProgress([2, 3, 4], 2), true);
});

test("a cycle that fails for a reason no earlier one did got further: it isn't a stall", () => {
  // tests check: no tests yet, then lint and build, then a review finding.
  assert.equal(newFailure([{ total: 1, ids: ["no-new-tests"] }, { total: 2, ids: ["lint-failed", "build-failed"] }, { total: 1, ids: ["test-finding"] }]), true);
  assert.equal(newFailure([{ total: 1, ids: ["test-finding"] }, { total: 1, ids: ["test-finding"] }]), false);
  assert.equal(newFailure([3, { total: 3, ids: ["lint-failed"] }]), true, "records from before ids were kept count as having none");
  assert.equal(newFailure([{ total: 1, ids: ["a"] }]), true);
  assert.equal(newFailure([]), false);
});

test("doctor reads mise pins and matches version prefixes", () => {
  assert.deepEqual(misePins('[tools]\nnode = "24"\nktlint = "1.8.0"\n'), { node: "24", ktlint: "1.8.0" });
  assert.ok(satisfies("24.22.3", "24") && satisfies("1.8.0", "1.8.0") && satisfies("x", null));
  assert.ok(!satisfies("240.1", "24") && !satisfies("17.0", "1"));
});

test("render states must be a non-empty object with plain names", () => {
  assert.equal(parseStates(undefined), undefined);
  assert.deepEqual(parseStates('{"open": {"appeared": true}}'), { open: { appeared: true } });
  for (const bad of ["[1]", "{}", "not json", '{"../x": {}}']) assert.throws(() => parseStates(bad), UsageError, bad);
});

test("build and test output become failures with file and line", () => {
  const swiftc = "/x/myapp/ios/A.swift:51:19: \x1b[1;31merror: \x1b[1;39mcannot convert value\x1b[0;0m\n   |  `- error: cannot convert value";
  assert.deepEqual(parseSwiftCompile(swiftc).map((f) => [f.id, f.line, f.message]), [["build-failed", 51, "cannot convert value"]]);
  assert.deepEqual(
    parseKotlinCompile("e: warnings found and -Werror specified\ne: file:///x/A.kt:12:5 'fun x(): Int' is deprecated.").map((f) => [f.line, f.message]),
    [[12, "'fun x(): Int' is deprecated."]],
  );
  const testing = "✘ Test appearingIsRecorded() recorded an issue at NoSuchFile.swift:14:9: Expectation failed: !model.state.appeared";
  assert.deepEqual(parseSwiftTesting(testing).map((f) => [f.test, f.file, f.line]), [["appearingIsRecorded", "NoSuchFile.swift", 14]]);
  assert.deepEqual(parseXCTest("/x/T.swift:18: error: -[CoreTests.PauseTests testPause] : XCTAssertEqual failed").map((f) => [f.test, f.line]), [["testPause", 18]]);
  const xml = `<testcase name="appearingIsRecorded" classname="com.mm.feature.a.AViewModelTest" time="0.1">
    <failure message="java.lang.AssertionError: should not appear" type="java.lang.AssertionError">java.lang.AssertionError: should not appear
	at org.junit.Assert.fail(Assert.java:89)
	at com.mm.feature.a.AViewModelTest$appearingIsRecorded$1.invokeSuspend(AViewModelTest.kt:19)
</failure></testcase><testcase name="passes" classname="com.mm.feature.a.AViewModelTest" time="0.1"/>`;
  assert.deepEqual(parseJUnitXml(xml).map((f) => [f.test, f.file, f.line, f.message]), [["appearingIsRecorded", "AViewModelTest.kt", 19, "appearingIsRecorded: java.lang.AssertionError: should not appear"]]);
});

test("scaffold verify commits the feature's module, test targets and shell registrations", async () => {
  const { scaffoldPaths } = await import("./feature.ts");
  assert.deepEqual(scaffoldPaths("timeline.index", ["ios", "android"]), [
    "ios/Modules/Package.swift",
    "ios/Modules/Sources/AppShell/FeatureRegistry.swift",
    "ios/Modules/Sources/Features/TimelineIndex",
    "ios/Modules/Tests/Features/TimelineIndexTests",
    "ios/Modules/Tests/Features/TimelineIndexSnapshots",
    "android/app/src/main/kotlin/com/example/myapp/shell/FeatureRegistry.kt",
    "android/feature/timeline-index",
  ]);
  assert.deepEqual(scaffoldPaths("timeline.index", ["android"]).length, 2);
});

test("reference capture takes a checkpoint or a manifest flow, and names what it doesn't know", () => {
  assert.equal(main(["reference", "capture", "a", "b", "c", "--device", "emulator-5554"]).exit, 64);
  const unknown = main(["reference", "capture", "no-such-flow", "--device", "emulator-5554"]);
  assert.deepEqual([unknown.output.status, unknown.output.failures[0].id], ["BLOCKED", "unknown-flow"]);
});

test("feature sync settles a registry conflict when one side already holds the other", () => {
  const cases = "enum FeatureRegistry {\n    // port-scaffold: routes\n        case \"timelineIndex\":\n";
  // main: the import list in swift-format's order; the feature: that, plus its own import and case.
  const main = `// port-scaffold: imports\nimport Core\nimport SwiftUI\nimport TimelineIndexFeature\n\n${cases}`;
  const branch = `// port-scaffold: imports\nimport AuthIntroFeature\nimport Core\nimport SwiftUI\nimport TimelineIndexFeature\n\n${cases}        case "intro":\n`;
  assert.equal(settleRegistry(branch, main), branch);
  assert.equal(settleRegistry(main, branch), branch);
  // Each side added a feature the other lacks: not settled here.
  const other = main.replace("import TimelineIndexFeature", "import MenuIndexFeature\nimport TimelineIndexFeature");
  assert.equal(settleRegistry(branch, other), null);
});

test("feature sync settles a registry conflict when each side only added features to the base", () => {
  const swift = (imports: string, cases: string) =>
    `${imports}\n\nenum FeatureRegistry {\n        switch route.name {\n        // port-scaffold: routes\n${cases}        case "timelineIndex":\n            return AnyView(TimelineIndexView(environment: environment))\n        default:\n            return nil\n        }\n}\n`;
  const view = (route: string, name: string) => `        case "${route}":\n            return AnyView(${name}View(environment: environment))\n`;
  // The base's scaffold form; the branch added login, main reordered the imports and added menuIndex.
  const base = swift("import Core\nimport SwiftUI\n// port-scaffold: imports\nimport TimelineIndexFeature", "");
  const branch = swift("import Core\nimport SwiftUI\n// port-scaffold: imports\nimport AuthLoginFeature\nimport TimelineIndexFeature", view("login", "AuthLogin"));
  const main = swift("// port-scaffold: imports\nimport Core\nimport MenuIndexFeature\nimport SwiftUI\nimport TimelineIndexFeature", view("menuIndex", "MenuIndex"));
  assert.equal(settleRegistry(branch, main), null);
  assert.equal(
    settleRegistry(branch, main, base, "ios"),
    swift("// port-scaffold: imports\nimport AuthLoginFeature\nimport Core\nimport MenuIndexFeature\nimport SwiftUI\nimport TimelineIndexFeature", view("login", "AuthLogin") + view("menuIndex", "MenuIndex")),
  );
  // A route main already draws, or a branch change beyond imports and cases: not settled.
  assert.equal(settleRegistry(branch, swift("// port-scaffold: imports\nimport Core\nimport SwiftUI\nimport TimelineIndexFeature\nimport WelcomeFeature", view("login", "Welcome")), base, "ios"), null);
  assert.equal(settleRegistry(branch.replace("return nil", "return AnyView(EmptyView())"), main, base, "ios"), null);

  const kotlin = (imports: string, cases: string) =>
    `package shell\n\n${imports}\n// port-scaffold: imports\n\nobject FeatureRegistry {\n        when (route.name) {\n            // port-scaffold: routes\n${cases}            "timelineIndex" -> { environment -> TimelineIndexRoute(environment) }\n\n            else -> null\n        }\n}\n`;
  const branchOf = (route: string, name: string) => `            "${route}" -> { environment -> ${name}Route(environment) }\n\n`;
  const androidBase = kotlin("import f.timelineindex.TimelineIndexRoute", "");
  const androidBranch = kotlin("import f.authlogin.AuthLoginRoute\nimport f.timelineindex.TimelineIndexRoute", branchOf("login", "AuthLogin"));
  const androidMain = kotlin("import f.menuindex.MenuIndexRoute\nimport f.timelineindex.TimelineIndexRoute", branchOf("menuIndex", "MenuIndex"));
  assert.equal(
    settleRegistry(androidBranch, androidMain, androidBase, "android"),
    kotlin("import f.authlogin.AuthLoginRoute\nimport f.menuindex.MenuIndexRoute\nimport f.timelineindex.TimelineIndexRoute", branchOf("login", "AuthLogin") + branchOf("menuIndex", "MenuIndex")),
  );
});

test("feature sync's conflict names every file, the ones it never settles first", () => {
  const registry = "ios/Modules/Sources/AppShell/FeatureRegistry.swift";
  const stores = "android/core/src/main/kotlin/com/example/myapp/core/AppStores.kt";
  // git's tail named only the registry; the stores conflict is the one that stopped the sync.
  const both = conflictMessage("feature/x", [registry, stores], "CONFLICT (content): Merge conflict in " + registry);
  assert.match(both, /sync never settles: android\/core\/src\/main\/kotlin\/com\/example\/myapp\/core\/AppStores\.kt;/);
  assert.match(both, /which sync settles alone: ios\/Modules\/Sources\/AppShell\/FeatureRegistry\.swift$/);
  assert.match(conflictMessage("feature/x", [registry], "tail"), /the scaffold's ios\/Modules\/Sources\/AppShell\/FeatureRegistry\.swift conflict in a way sync doesn't settle/);
  assert.equal(conflictMessage("feature/x", [], "fatal: refusing"), "merging main into feature/x failed and was aborted: fatal: refusing");
});

test("feature sync settles Package.swift when the branch only added feature names", () => {
  const pkg = (names: string[], tail = "") =>
    `let features: [String] = [\n    // port-scaffold: features\n${names.map((name) => `    "${name}",\n`).join("")}]\n${tail}`;
  const base = pkg(["TimelineIndex"]);
  assert.equal(settlePackage(pkg(["AuthLogin", "TimelineIndex"]), pkg(["AuthIntro", "MenuIndex", "TimelineIndex"]), base), pkg(["AuthIntro", "AuthLogin", "MenuIndex", "TimelineIndex"]));
  // The branch changed more than the list, dropped a name, or there's no base: not settled.
  assert.equal(settlePackage(pkg(["AuthLogin", "TimelineIndex"], "let other = 1\n"), pkg(["MenuIndex", "TimelineIndex"]), base), null);
  assert.equal(settlePackage(pkg(["AuthLogin"]), pkg(["MenuIndex", "TimelineIndex"]), base), null);
  assert.equal(settlePackage(pkg(["AuthLogin", "TimelineIndex"]), pkg(["MenuIndex", "TimelineIndex"]), undefined), null);
});

test("--help prints the contract's signatures and runs nothing", () => {
  const contract = [
    "| Command | Does |",
    '| `rn2native escalate <run-id> --reason <code> --note "<one line>"` | Writes it. |',
    "| `rn2native gate <scope> [--through <gate>]` | Gates. |",
    "| `rn2native gate-other` | Not gate. |",
    "| `rn2native run <feature> [--platform ios\\|android]` | Runs. |",
  ].join("\n");
  assert.deepEqual(usageFor(contract, "gate", undefined), ["rn2native gate <scope> [--through <gate>]"]);
  assert.deepEqual(usageFor(contract, "run", "auth.login"), ["rn2native run <feature> [--platform ios|android]"]);
  assert.equal(usageFor(contract, "nope", undefined).length, 0);
  const help = main(["escalate", "--help"]);
  assert.equal(help.output.status, "PASS");
  assert.match(String((help.output.data.usage as string[])[0]), /^rn2native escalate <run-id>/);
  assert.equal(main(["ci", "--help"]).output.status, "PASS");
});

test("doctor reports a missing optional tool without failing on it", () => {
  const missing = { needed_for: "test", probe: ["rn2native-no-such-tool", "--version"] as [string, string], version: /(\d+)/, required: null, hint: "install it" };
  const report = doctor([
    { name: "speedup", ...missing, optional: true },
    { name: "needed", ...missing },
  ]);
  const tools = report.data.tools as Array<{ name: string; ok: boolean; optional?: true }>;
  assert.deepEqual(
    tools.map(({ name, ok, optional }) => ({ name, ok, optional })),
    [
      { name: "speedup", ok: false, optional: true },
      { name: "needed", ok: false, optional: undefined },
    ],
  );
  assert.ok(report.failures.some((f) => f.message.startsWith("needed ")));
  assert.ok(!report.failures.some((f) => f.message.startsWith("speedup ")));
});

test("a usage lookup inside an agent run isn't logged: `escalate --help` doesn't read as the skill escalating", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-help-"));
  const cli = join(import.meta.dirname, "main.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", cli, ...args], { env: { ...process.env, [HANDOFF_ENV]: dir }, encoding: "utf8" });
  assert.equal(run("escalate", "--help").status, 0);
  assert.equal(existsSync(join(dir, "commands.jsonl")), false);
  run("escalate");
  assert.match(readFileSync(join(dir, "commands.jsonl"), "utf8"), /"command":"escalate","status":"INVALID"/);
});

test("a value the owner lists as public (a demo login in the RN app's open source) isn't a secret; nothing else changes", () => {
  const code = 'let password = "demoPass123"';
  assert.deepEqual(findSecrets(code, [], []), ["password-assignment"]);
  assert.deepEqual(findSecrets(code, [], ["demoPass123"]), []);
  assert.deepEqual(findSecrets(`${code}\nkeyPassword "realSecret1"`, [], ["demoPass123"]), ["password-assignment"]);
  // The test account's values are caught whatever the list says.
  assert.deepEqual(findSecrets(code, ["demoPass123"], ["demoPass123"]), ["test-account"]);
  assert.equal(redact(code, [], ["demoPass123"]), code);
  assert.equal(redact('password: "hunter22"', [], ["demoPass123"]), '[redacted:password-assignment]"');
  const config = join(mkdtempSync(join(tmpdir(), "rn2native-public-")), "config.json");
  writeFileSync(config, JSON.stringify({ redaction: { public_values: ["demoPass123", "abc", 5] } }));
  assert.deepEqual(publicValues(config), ["demoPass123"]);
});

test("a different test failing is a new failure, not the same one again", () => {
  const heading = failureKey("behavior", { id: "test-failed", message: "m", test: "headingLinesAre44Apart", file: "a.swift" } as never);
  const exciting = failureKey("behavior", { id: "test-failed", message: "m", test: "excitingLineSits16BelowTheHeading", file: "a.swift" } as never);
  assert.notEqual(heading, exciting);
  assert.equal(heading, failureKey("behavior", { id: "test-failed", message: "other words", test: "headingLinesAre44Apart", file: "a.swift" } as never));
  assert.equal(newFailure([{ total: 1, ids: [heading] }, { total: 1, ids: [heading] }, { total: 1, ids: [exciting] }]), true);
  assert.notEqual(failureKey("lint", { id: "lint", message: "m", rule: "R1", file: "a.kt" } as never), failureKey("lint", { id: "lint", message: "m", rule: "R1", file: "b.kt" } as never));
});
