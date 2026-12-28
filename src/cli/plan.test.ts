// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync as mkdirTmp, mkdtempSync as mkdtempTmp, writeFileSync as writeTmp } from "node:fs";
import { tmpdir as tmpdirOf } from "node:os";
import { join as joinTmp } from "node:path";
import { test } from "node:test";

import { parseActions } from "./feature.ts";
import { declaredTests, junitOutcomes, swiftTestingOutcomes, xctestOutcomes } from "./parse.ts";
import { checkPlan, coveredBy, parsePlan, reanchor, writesFor, writesProblem } from "./plan.ts";
import { UsageError } from "./result.ts";
import { checkFlow, judgeOutcomes, outsideWrite } from "./tests.ts";

const PLAN = `# timeline.index

## skeleton
- behavior: Shows a spinner while loading | reference/rn/app/a.tsx:10
- state: timeline.index.loading

## unlock card wording
- edge: Add-on owners see the add-on wording | reference/rn/app/b.tsx:4
- decision: timeline.index-bug-1 | fix | The placeholder card goes away | reference/rn/app/b.tsx:9
- state: timeline.index.free
`;
const states = ["timeline.index.loading", "timeline.index.free"];
const always = () => true;
const ids = (failures: Array<{ id: string; line?: number }>) => failures.map((f) => `${f.id}@${f.line ?? "-"}`);

test("a §4 plan parses into checkpoints and passes", () => {
  const plan = parsePlan(PLAN.replace("## unlock card wording", "## unlock-card-wording"));
  assert.deepEqual(plan.checkpoints.map((cp) => [cp.name, cp.lines.length]), [["skeleton", 2], ["unlock-card-wording", 3]]);
  assert.deepEqual(checkPlan(plan, "timeline.index", states, always), []);
});

test("plan check finds format, coverage, reference and decision errors with lines", () => {
  const bad = `# timeline.index

## first-thing
Some prose.
- behavior: No reference | somewhere
- state: timeline.index.loading
- state: timeline.index.loading
- state: timeline.index.unknown
- decision: bug-1 | fix | x | reference/rn/app/a.tsx:1
`;
  const failures = checkPlan(parsePlan(bad), "timeline.index", states, (ref) => ref !== "reference/rn/app/a.tsx:1");
  assert.deepEqual(ids(failures), [
    "plan-format@4",
    "plan-format@5",
    "plan-format@3",
    "plan-state@7",
    "plan-state@8",
    "plan-ref@9",
    "plan-format@9",
    "plan-state@1",
  ]);
  assert.match(failures[2].message, /skeleton/);
  assert.match(failures.at(-1)!.message, /timeline\.index\.free/);
  assert.ok(checkPlan(parsePlan(PLAN), "timeline.index", states, always).some((f) => /2–6 lowercase words/.test(f.message)), "spaces aren't a checkpoint id");
  assert.ok(checkPlan(parsePlan(PLAN), "auth.login", states, always).some((f) => f.line === 1 && /# auth\.login/.test(f.message)));
});

test("a covered line names an earlier checkpoint", () => {
  const base = PLAN.replace("## unlock card wording", "## unlock-card-wording");
  const covered = (line: string) => parsePlan(base.replace("- state: timeline.index.free", `${line}\n- state: timeline.index.free`));
  const plan = covered("- covered: skeleton | The wording shipped with the skeleton");
  assert.deepEqual(checkPlan(plan, "timeline.index", states, always), []);
  assert.equal(coveredBy(plan.checkpoints[1]), "skeleton");
  assert.equal(coveredBy(plan.checkpoints[0]), null);
  // Not itself, not a later or unknown checkpoint, and at most once.
  assert.deepEqual(ids(checkPlan(covered("- covered: unlock-card-wording | itself"), "timeline.index", states, always)), ["plan-format@10"]);
  assert.deepEqual(ids(checkPlan(covered("- covered: app-guide | later"), "timeline.index", states, always)), ["plan-format@10"]);
  assert.deepEqual(
    ids(checkPlan(covered("- covered: skeleton | one\n- covered: skeleton | two"), "timeline.index", states, always)),
    ["plan-format@11"],
  );
  // A covered checkpoint still needs behavior or edge lines to test.
  const bare = parsePlan(`# timeline.index\n\n## skeleton\n- behavior: Spinner | reference/rn/app/a.tsx:10\n- state: timeline.index.loading\n\n## owners-see-it\n- covered: skeleton | built\n- state: timeline.index.free\n`);
  assert.ok(checkPlan(bare, "timeline.index", states, always).some((f) => /no behavior or edge lines/.test(f.message)));
});

test("new tests must fail on the stub and earlier tests must keep passing", () => {
  const outcomes = [
    { name: "old", passed: true },
    { name: "broken", passed: false },
    { name: "fails", passed: false },
    { name: "passes", passed: true },
  ];
  assert.deepEqual(judgeOutcomes(outcomes, ["old", "broken", "fails"], ["old", "broken"]).map((f) => f.id), ["existing-test-failed"]);
  assert.deepEqual(judgeOutcomes(outcomes, ["old", "fails", "passes", "ghost"], ["old"]).map((f) => f.id), ["passes-on-stub", "test-not-run"]);
  assert.deepEqual(judgeOutcomes(outcomes, ["old"], ["old"]).map((f) => f.id), ["no-new-tests"]);
  // A test locked for a later checkpoint (a plan reordered after its lock) may fail; it is not new.
  assert.deepEqual(judgeOutcomes(outcomes, ["old", "broken", "fails"], ["old", "broken"], ["broken"]).map((f) => f.id), []);
  // A covered checkpoint's new tests may pass on the stub; they must still run, and be there.
  assert.deepEqual(judgeOutcomes(outcomes, ["old", "fails", "passes", "ghost"], ["old"], [], true).map((f) => f.id), ["test-not-run"]);
  assert.deepEqual(judgeOutcomes(outcomes, ["old"], ["old"], [], true).map((f) => f.id), ["no-new-tests"]);
});

test("changes outside the write paths are found", () => {
  const allowed = ["ios/Modules/Tests/Features/TimelineIndexTests/", "shared/fixtures/", "shared/e2e/fixtures/", "shared/e2e/checkpoints/timeline.index/skeleton.yaml"];
  const changed = ["ios/Modules/Tests/Features/TimelineIndexTests/A.swift", "shared/e2e/checkpoints/timeline.index/skeleton.yaml", "shared/e2e/fixtures/no-progress.json", "ios/Modules/Sources/Features/TimelineIndex/X.swift", "shared/e2e/checkpoints/timeline.index/other.yaml"];
  assert.deepEqual(outsideWrite(changed, allowed), ["ios/Modules/Sources/Features/TimelineIndex/X.swift", "shared/e2e/checkpoints/timeline.index/other.yaml"]);
});

test("checkpoint flows select by test ID and capture every state", () => {
  const flow = `appId: x\n---\n- tapOn:\n    id: timeline-card\n- tapOn: "Unlock more"\n- takeScreenshot: timeline.index.loading\n`;
  assert.deepEqual(checkFlow(flow, "f.yaml", ["timeline.index.loading", "timeline.index.free"]).map((f) => [f.id, f.line ?? null]), [
    ["flow-selector", 5],
    ["flow-capture", null],
  ]);
  // A wait may match text; a text selector after the wait, or in a tap, still may not.
  const wait = `appId: x\n---\n- extendedWaitUntil:\n    visible:\n      text: ".*Locked.*"\n    timeout: 20000\n- tapOn:\n    text: "Go"\n- assertVisible:\n    text: "Done"\n- takeScreenshot: s\n`;
  assert.deepEqual(checkFlow(wait, "f.yaml", ["s"]).map((f) => [f.id, f.line ?? null]), [
    ["flow-selector", 8],
    ["flow-selector", 10],
  ]);
});

test("a flow never taps a screen point; a tap by text or label needs a `# by text:` comment, which covers one command", () => {
  const points = `appId: x\n---\n- tapOn:\n    point: "20%,84%"\n- takeScreenshot: s\n`;
  assert.deepEqual(checkFlow(points, "f.yaml", ["s"]).map((f) => [f.id, f.line ?? null]), [["flow-point-tap", 4]]);
  const byText = [
    "appId: x",
    "---",
    "# by text: RN gives the favorite button no testID, only its accessibility label",
    "- tapOn:",
    "    text: \"Add to favorites\"",
    "    retryTapIfNoChange: false",
    "- assertVisible:",
    "    text: \"Remove from favorites\"",
    "- takeScreenshot: s",
    "",
  ].join("\n");
  assert.deepEqual(checkFlow(byText, "f.yaml", ["s"]).map((f) => [f.id, f.line ?? null]), [["flow-selector", 8]], "the comment covers the tap, not the assertion after it");
  const inCard = `appId: x\n---\n- tapOn:\n    text: "RNR 380.*"\n    point: "15%,80%"\n- tapOn:\n    below:\n      text: "Episodes"\n    index: 0\n    point: "92%,50%"\n- takeScreenshot: s\n`;
  assert.deepEqual(checkFlow(inCard, "f.yaml", ["s"]).map((f) => [f.id, f.line ?? null]), [["flow-selector", 4], ["flow-selector", 8]], "a point under a selector is relative to the element: only the uncommented text selectors are flagged");
  const commentedPoint = `appId: x\n---\n# by text: nothing names it\n- tapOn:\n    point: "50%,50%"\n- takeScreenshot: s\n`;
  assert.deepEqual(checkFlow(commentedPoint, "f.yaml", ["s"]).map((f) => f.id), ["flow-point-tap"], "the comment allows text, never a point");
});

test("per-test outcomes come from Swift Testing, XCTest and JUnit output", () => {
  const swift = "✔ Test appears() passed after 0.001 seconds.\n✘ Test loads() failed after 0.002 seconds with 1 issue.";
  assert.deepEqual(swiftTestingOutcomes(swift), [{ name: "appears", passed: true }, { name: "loads", passed: false }]);
  assert.deepEqual(xctestOutcomes("Test Case '-[CoreTests.PauseTests testPause]' failed (0.01 seconds)."), [{ name: "testPause", passed: false }]);
  const xml = `<testcase name="a" classname="X" time="0"/><testcase name="b" classname="X"><failure message="m">x</failure></testcase><testcase name="c" classname="X"><skipped/></testcase>`;
  assert.deepEqual(junitOutcomes(xml), [{ name: "a", passed: true }, { name: "b", passed: false }]);
  const source = "@Test func appears() async {}\n@Test(\"x\") @MainActor func loads() {}\nfunc testPause() {}\n@Test fun `shows the card`() = runTest {}\n";
  assert.deepEqual(declaredTests(source).sort(), ["appears", "loads", "shows the card", "testPause"]);
});

test("drive actions are a non-empty array of single-case objects", () => {
  assert.deepEqual(parseActions('[{"onAppear": {}}, {"select": {"id": 3}}]'), [{ onAppear: {} }, { select: { id: 3 } }]);
  for (const bad of [undefined, "[]", "x", '[{"a": 1}]', '[{"a": {}, "b": {}}]', '{"a": {}}']) assert.throws(() => parseActions(bad), UsageError, String(bad));
});

test("a short-lived capture point needs its flow to hold the state's operations", () => {
  const held = { "timeline.index.loading": ["Feed"] };
  const unheld = `appId: x\n---\n- takeScreenshot: timeline.index.loading\n`;
  assert.deepEqual(checkFlow(unheld, "f.yaml", ["timeline.index.loading"], held).map((f) => f.id), ["flow-transient-unheld"]);
  const holding = `# hold: Feed\nappId: x\n---\n- takeScreenshot: timeline.index.loading\n`;
  assert.deepEqual(checkFlow(holding, "f.yaml", ["timeline.index.loading"], held), []);
  // States that aren't short-lived need no hold.
  assert.deepEqual(checkFlow(unheld, "f.yaml", ["timeline.index.loading"]), []);
});

test("an empty-state capture point needs its flow to empty the state's operations", () => {
  const emptied = { "timeline.index.no-items-today": ["Feed"] };
  const live = `appId: x\n---\n- takeScreenshot: timeline.index.no-items-today\n`;
  assert.deepEqual(checkFlow(live, "f.yaml", ["timeline.index.no-items-today"], {}, emptied).map((f) => f.id), ["flow-empty-unmocked"]);
  const holding = `# hold: Feed\nappId: x\n---\n- takeScreenshot: timeline.index.no-items-today\n`;
  assert.deepEqual(checkFlow(holding, "f.yaml", ["timeline.index.no-items-today"], {}, emptied).map((f) => f.id), ["flow-empty-unmocked"], "a hold isn't an empty");
  const emptying = `# empty: Feed\nappId: x\n---\n- takeScreenshot: timeline.index.no-items-today\n`;
  assert.deepEqual(checkFlow(emptying, "f.yaml", ["timeline.index.no-items-today"], {}, emptied), []);
});

test("an error-state capture point needs its flow to fail the state's operations", () => {
  const failed = { "timeline.index.session-expired": ["AccountAccess", "RefreshToken"] };
  const live = `appId: x\n---\n- takeScreenshot: timeline.index.session-expired\n`;
  assert.deepEqual(checkFlow(live, "f.yaml", ["timeline.index.session-expired"], {}, {}, failed).map((f) => f.id), ["flow-fail-unmocked"]);
  const half = `# fail: RefreshToken\nappId: x\n---\n- takeScreenshot: timeline.index.session-expired\n`;
  assert.deepEqual(checkFlow(half, "f.yaml", ["timeline.index.session-expired"], {}, {}, failed).map((f) => f.message), [
    'timeline.index.session-expired is an error state: fail AccountAccess with a "# fail: AccountAccess, RefreshToken" header',
  ]);
  const failing = `# fail: AccountAccess, RefreshToken\nappId: x\n---\n- takeScreenshot: timeline.index.session-expired\n`;
  assert.deepEqual(checkFlow(failing, "f.yaml", ["timeline.index.session-expired"], {}, {}, failed), []);
});

test("a writes line grants paths outside the module; plan check vets them", () => {
  const plan = parsePlan(
    [
      "# auth.intro",
      "",
      "## skeleton",
      "- behavior: x | reference/rn/a.ts:1",
      "- writes: ios/App/MyAppApp.swift android/app/src/main/kotlin/com/example/myapp/MainActivity.kt | the feature owns the launch route",
      "- writes: rn2native ios/Modules/Package.swift android/feature/timeline-index/x.kt ../etc ios/../tooling | bad",
    ].join("\n"),
  );
  assert.deepEqual(plan.errors, []);
  const cp = plan.checkpoints[0];
  assert.deepEqual(writesFor(cp, "ios"), ["ios/App/MyAppApp.swift", "ios/Modules/Package.swift", "ios/../tooling"]);
  assert.deepEqual(writesFor(cp, "android"), ["android/app/src/main/kotlin/com/example/myapp/MainActivity.kt", "android/feature/timeline-index/x.kt"]);
  const problems = checkPlan(plan, "auth.intro", [], () => true).filter((f) => f.message.startsWith("writes:")).map((f) => f.message);
  assert.deepEqual(problems, [
    'writes: "rn2native" isn\'t a path in ios/ or android/',
    'writes: "ios/Modules/Package.swift" is a protected path',
    'writes: "android/feature/timeline-index/x.kt" belongs to another feature (only its main sources can be granted)',
    'writes: "../etc" isn\'t a path in ios/ or android/',
    'writes: "ios/../tooling" isn\'t a path in ios/ or android/',
  ]);
  assert.equal(writesProblem("ios/App/MyAppApp.swift", "auth.intro"), null);
});

test("a writes line may grant another feature's main sources, never its tests, snapshots or build", () => {
  assert.equal(writesProblem("ios/Modules/Sources/Features/TimelineIndex/TimelineIndexModel.swift", "today.onboarding"), null);
  assert.equal(writesProblem("android/feature/timeline-index/src/main/kotlin/a/TimelineIndexViewModel.kt", "today.onboarding"), null);
  const refused = "belongs to another feature (only its main sources can be granted)";
  assert.equal(writesProblem("ios/Modules/Tests/Features/TimelineIndexTests/A.swift", "today.onboarding"), refused);
  assert.equal(writesProblem("ios/Modules/Tests/Features/TimelineIndexSnapshots/A.swift", "today.onboarding"), refused);
  assert.equal(writesProblem("android/feature/timeline-index/src/test/kotlin/a/ATest.kt", "today.onboarding"), refused);
  assert.equal(writesProblem("android/feature/timeline-index/build.gradle.kts", "today.onboarding"), refused);
});

test("a dedupes line names a fix decision of the plan", () => {
  const text = (id: string) =>
    [
      "# f.x",
      "",
      "## skeleton",
      "- behavior: x | reference/rn/a.ts:1",
      "- decision: f.x-bug-1 | fix | sent once | reference/rn/a.ts:1",
      "- decision: f.x-bug-2 | keep | k | reference/rn/a.ts:1",
      `- dedupes: ${id} | Viewer, AccountAccess`,
    ].join("\n");
  const plan = parsePlan(text("f.x-bug-1"));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.checkpoints[0].lines.at(-1), { kind: "dedupes", decision: "f.x-bug-1", operations: ["Viewer", "AccountAccess"], line: 7 });
  const dedupeErrors = (id: string) => checkPlan(parsePlan(text(id)), "f.x", [], () => true).filter((f) => f.message.startsWith("dedupes:"));
  assert.deepEqual(dedupeErrors("f.x-bug-1"), []);
  assert.equal(dedupeErrors("f.x-bug-2").length, 1);
  assert.equal(dedupeErrors("f.x-bug-9").length, 1);
});

test("a differs line names a fix decision of the plan and state paths", () => {
  const text = (id: string, paths = "playback.videoPaused, route.current") =>
    [
      "# f.x",
      "",
      "## skeleton",
      "- behavior: x | reference/rn/a.ts:1",
      "- decision: f.x-bug-1 | fix | keeps playing | reference/rn/a.ts:1",
      "- decision: f.x-bug-2 | keep | k | reference/rn/a.ts:1",
      `- differs: ${id} | ${paths}`,
    ].join("\n");
  const plan = parsePlan(text("f.x-bug-1"));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.checkpoints[0].lines.at(-1), { kind: "differs", decision: "f.x-bug-1", paths: ["playback.videoPaused", "route.current"], line: 7 });
  const errors = (id: string) => checkPlan(parsePlan(text(id)), "f.x", [], () => true).filter((f) => f.message.startsWith("differs:"));
  assert.deepEqual(errors("f.x-bug-1"), []);
  assert.equal(errors("f.x-bug-2").length, 1);
  assert.equal(errors("f.x-bug-9").length, 1);
  // A whole top-level section isn't a path: name the fields.
  assert.equal(parsePlan(text("f.x-bug-1", "playback")).errors.length, 1);
});

test("a flow that clears the app's data can't also have mocks: clearState wipes them", () => {
  const cleared = `# hold: Authenticate\nappId: x\n---\n- launchApp:\n    clearState: true\n    stopApp: true\n- takeScreenshot: auth.login.signing-in\n`;
  const out = checkFlow(cleared, "f.yaml", ["auth.login.signing-in"]);
  assert.deepEqual(out.map((f) => f.id), ["flow-mocks-cleared"]);
  assert.match(out[0].message, /Authenticate.*start-signed-out\.yaml/);
  const subflow = `# hold: Authenticate\nappId: x\n---\n- runFlow: ../../subflows/start-signed-out.yaml\n- takeScreenshot: auth.login.signing-in\n`;
  assert.deepEqual(checkFlow(subflow, "f.yaml", ["auth.login.signing-in"]), []);
  const unmocked = `appId: x\n---\n- launchApp:\n    clearState: true\n- takeScreenshot: auth.login.shown\n`;
  assert.deepEqual(checkFlow(unmocked, "f.yaml", ["auth.login.shown"]), [], "without mocks a fresh start is fine");
});

test("an empty-is-absent line names a fix decision and Op.variable pairs", () => {
  const text = (id: string, vars = "ForgottenPassword.email") =>
    ["# f.x", "", "## skeleton", "- behavior: x | reference/rn/a.ts:1", "- decision: f.x-bug-1 | fix | sends empty | reference/rn/a.ts:1", "- decision: f.x-bug-2 | keep | k | reference/rn/a.ts:1", `- empty-is-absent: ${id} | ${vars}`].join("\n");
  const plan = parsePlan(text("f.x-bug-1", "ForgottenPassword.email, Other.name"));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.checkpoints[0].lines.at(-1), { kind: "empty-is-absent", decision: "f.x-bug-1", variables: ["ForgottenPassword.email", "Other.name"], line: 7 });
  const errors = (id: string) => checkPlan(parsePlan(text(id)), "f.x", [], () => true).filter((f) => f.message.startsWith("empty-is-absent:"));
  assert.deepEqual(errors("f.x-bug-1"), []);
  assert.equal(errors("f.x-bug-2").length, 1);
  // A bare operation (no variable) isn't a valid line.
  assert.equal(parsePlan(text("f.x-bug-1", "ForgottenPassword")).errors.length, 1);
});

test("a citation the re-pinned RN code moved follows its excerpt; one it can't place stays for the check to report", () => {
  const root = mkdtempTmp(joinTmp(tmpdirOf(), "reanchor-"));
  mkdirTmp(joinTmp(root, "reference/rn/app"), { recursive: true });
  const code = ["import x", "", "// added by the new pin", "// and more", "// and more", "", "export const timeout = 10000", "const a = 1", "const a = 1"];
  writeTmp(joinTmp(root, "reference/rn/app/api.ts"), code.join("\n"));
  const plan = [
    "# shop.cart",
    "",
    "## skeleton",
    "- behavior: a load gives up after 10 seconds | reference/rn/app/api.ts:1 `export const timeout = 10000`",
    "- edge: the value twice | reference/rn/app/api.ts:1 `const a = 1`",
    "- edge: still near | reference/rn/app/api.ts:2 `import x`",
    "",
  ].join("\n");
  const { text, moved } = reanchor(root, plan);
  assert.deepEqual(moved, [{ from: "reference/rn/app/api.ts:1", to: "reference/rn/app/api.ts:7" }]);
  assert.match(text, /api\.ts:7 `export const timeout = 10000`/);
  assert.match(text, /api\.ts:1 `const a = 1`/, "on two lines: which one is meant isn't known");
  assert.match(text, /api\.ts:2 `import x`/, "within 3 lines: unchanged");
});
