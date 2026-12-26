// node --test src/parity/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";

import { compareRuns, fixtureSource, isInfraFailure, runControl, runFixture, signInArgs, staleReference, traceWindow, withFlowMocks } from "./run.ts";
import { FIXTURE } from "../testing.ts";
import { arrivalScreen, flowBackup, flowEmpties, flowFails, flowHolds, segmentFlow } from "./segment.ts";

const FLOWS = join(FIXTURE, "shared/e2e/flows");

test("arrival assertions on a screen root are checkpoint boundaries", () => {
  assert.equal(arrivalScreen({ extendedWaitUntil: { visible: { id: "ManualDay_Screen" }, timeout: 15000 } }), "ManualDay");
  assert.equal(arrivalScreen({ assertVisible: { id: "Login_Screen" } }), "Login");
  assert.equal(arrivalScreen({ assertVisible: "Register_Screen" }), "Register");
  assert.equal(arrivalScreen({ extendedWaitUntil: { visible: { id: "MobilityIndex_ManualCard_2" } } }), null);
  assert.equal(arrivalScreen({ tapOn: { id: "ManualDay_Screen" } }), null);
});

test("workout-complete splits at every screen it asserts, launch first", () => {
  const path = join(FLOWS, "workout-complete.yaml");
  const segments = segmentFlow(readFileSync(path, "utf8"), path);
  assert.deepEqual(
    segments.map((s) => s.checkpoint),
    ["TodayIndex", "Plan", "Workout", "WorkoutDone", "Plan"],
  );
  assert.match(segments[0].yaml, /^# fixture: subscriber\n/, "the first segment seeds the fixture");
  assert.ok(segments.slice(1).every((s) => !s.yaml.includes("# fixture:")), "later segments don't reseed");
});

test("every shared flow segments, keeps all its commands and uses absolute subflow paths", () => {
  for (const file of readdirSync(FLOWS).filter((f) => f.endsWith(".yaml"))) {
    const path = join(FLOWS, file);
    const original = parseAllDocuments(readFileSync(path, "utf8"))[1].toJS() as unknown[];
    const segments = segmentFlow(readFileSync(path, "utf8"), path);
    const commands = segments.flatMap((s) => parseAllDocuments(s.yaml)[1].toJS() as unknown[]);
    assert.equal(commands.length, original.length, `${file}: commands lost or added`);
    for (const segment of segments) {
      assert.ok(!/(runFlow|file): \.\.?\//.test(segment.yaml), `${file}: relative path left in a segment`);
      assert.match(segment.yaml, /^appId: \$\{APP_ID\}$/m, `${file}: segment lost its appId`);
    }
  }
});

test("the trace window is what arrived since the previous pull, across the probe's cap", () => {
  assert.deepEqual(traceWindow([], ["a", "b"]), ["a", "b"]);
  assert.deepEqual(traceWindow(["a", "b"], ["a", "b", "c", "d"]), ["c", "d"]);
  assert.deepEqual(traceWindow(["a", "b"], ["a", "b"]), []);
  // The probe keeps the last 1000 lines, so the oldest ones drop off.
  assert.deepEqual(traceWindow(["a", "b", "c"], ["b", "c", "d", "e"]), ["d", "e"]);
});

test("runs compare checkpoint by checkpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-runs-"));
  const state = (accessLevel: string) => ({ route: { current: "todayIndex" }, stores: { user: { id: 1, accessLevel } } });
  const run = (name: string, checkpoints: Array<[string, object]>) => {
    checkpoints.forEach(([cp, s], i) => {
      const cpDir = join(dir, name, `${String(i + 1).padStart(2, "0")}-${cp}`);
      mkdirSync(cpDir, { recursive: true });
      writeFileSync(join(cpDir, "state.json"), JSON.stringify(s));
      writeFileSync(join(cpDir, "trace.jsonl"), "");
    });
    return join(dir, name);
  };
  const a = run("a", [["TodayIndex", state("activeSubscriber")], ["MenuIndex", state("activeSubscriber")]]);
  const b = run("b", [["TodayIndex", state("activeSubscriber")], ["MenuIndex", state("activeSubscriber")]]);
  const c = run("c", [["TodayIndex", state("activeSubscriber")], ["MenuIndex", state("noPurchase")]]);
  const d = run("d", [["TodayIndex", state("activeSubscriber")]]);
  assert.deepEqual(compareRuns(a, b), []);
  assert.deepEqual(compareRuns(a, c).map((f) => f.path), ["02-MenuIndex/session.accessLevel"]);
  assert.equal(compareRuns(a, d)[0].id, "checkpoint-mismatch");
  // Before a feature's last checkpoint only the route and requests count.
  assert.deepEqual(compareRuns(a, c, "route-trace"), []);
  const e = run("e", [["TodayIndex", state("activeSubscriber")], ["MenuIndex", { ...state("activeSubscriber"), route: { current: "menuSettings" } }]]);
  assert.deepEqual(compareRuns(a, e, "route-trace").map((f) => f.path), ["02-MenuIndex/route"]);
  writeFileSync(join(c, "02-MenuIndex", "trace.jsonl"), `${JSON.stringify({ operationName: "Flow", operationType: "query", route: "bottomStack", variables: {} })}\n`);
  assert.deepEqual(compareRuns(a, c, "route-trace").map((f) => f.id), ["trace-diff"]);
  // Nor is persisted storage compared then.
  writeFileSync(join(a, "persisted.json"), JSON.stringify({ schema: "rn2native-parity-persisted/1", users: {} }));
  assert.equal(compareRuns(a, b, "route-trace").length, 0);
  assert.equal(compareRuns(a, b)[0].id, "persisted-missing");
  // A capture on a screen another feature hasn't ported holds that screen's mount work: route and
  // requests only, and no persisted storage when the run ends there.
  const intro = (accessLevel: string) => ({ ...state(accessLevel), route: { current: "flowIntro" } });
  const f = run("f", [["TodayIndex", state("activeSubscriber")], ["end", intro("activeSubscriber")]]);
  const g = run("g", [["TodayIndex", state("activeSubscriber")], ["end", intro("noPurchase")]]);
  writeFileSync(join(f, "persisted.json"), JSON.stringify({ schema: "rn2native-parity-persisted/1", users: {} }));
  // Compared in full, the end's state differs and g has no persisted storage.
  assert.deepEqual(compareRuns(f, g).map((x) => x.id), ["state-diff", "persisted-missing"]);
  assert.deepEqual(compareRuns(f, g, "full", [], [], ["FlowIntro"]), []);
  // The route and requests still count there.
  writeFileSync(join(g, "02-end", "trace.jsonl"), `${JSON.stringify({ operationName: "Flow", operationType: "query", route: "bottomStack", variables: {} })}\n`);
  assert.deepEqual(compareRuns(f, g, "full", [], [], ["FlowIntro"]).map((x) => x.id), ["trace-diff"]);
  const h = run("h", [["TodayIndex", state("activeSubscriber")], ["end", { ...intro("activeSubscriber"), route: { current: "flowIndex" } }]]);
  assert.deepEqual(compareRuns(f, h, "full", [], [], ["FlowIntro"]).map((x) => x.path), ["02-end/route"]);
});

test("a failed step decides FAIL even when the driver logged connection retries", () => {
  const debug = mkdtempSync(join(tmpdir(), "parity-debug-.maestro-tests-"));
  const dir = join(debug, ".maestro/tests/2026-11-14_180302");
  mkdirSync(join(dir, "flow"), { recursive: true });
  writeFileSync(join(dir, "maestro.log"), "xcTestDriverStatusCheck: Failed to connect to /127.0.0.1:58009\n");
  writeFileSync(join(dir, "flow/commands-(flow).json"), JSON.stringify([{ metadata: { status: "FAILED", error: { message: "Assertion is false: id: TabBar_Today is visible" } } }]));
  assert.equal(isInfraFailure(`  app-launch … FAILED (130s)\n    Debug output: ${dir}`), false);
  writeFileSync(join(dir, "flow/commands-(flow).json"), JSON.stringify([{ metadata: { status: "FAILED", error: { message: "UNAVAILABLE: io exception" } } }]));
  assert.equal(isInfraFailure(`Debug output: ${dir}`), true);
  assert.equal(isInfraFailure("bin/e2e: no booted iOS simulator"), true);
});

test("a flow's # hold: header names the operations it holds", () => {
  assert.deepEqual(flowHolds("# fixture: subscriber\n# hold: Flow, CheckAuthAndAccess\nappId: x\n---\n- launchApp\n"), [
    "Flow",
    "CheckAuthAndAccess",
  ]);
  assert.deepEqual(flowHolds("# fixture: subscriber\nappId: x\n---\n- launchApp\n"), []);
});

test("a flow's # empty: header names the operations it empties, apart from its holds", () => {
  const text = "# fixture: subscriber\n# hold: CheckAuthAndAccess\n# empty: Flow\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(flowEmpties(text), ["Flow"]);
  assert.deepEqual(flowHolds(text), ["CheckAuthAndAccess"]);
  assert.deepEqual(flowEmpties("# fixture: subscriber\nappId: x\n---\n- launchApp\n"), []);
});

test("a run's --backup empty mock reaches the sign-in", () => {
  assert.deepEqual(signInArgs("emulator-5554", ["--clock", "2026-11-07T08:00:00Z"]), ["app", "sign-in", "--device", "emulator-5554"]);
  assert.deepEqual(signInArgs("emulator-5554", ["--clock", "2026-11-07T08:00:00Z", "--backup", "empty", "--access", "noPurchase"]), [
    "app", "sign-in", "--device", "emulator-5554", "--backup", "empty",
  ]);
});

test("a flow's # fail: header names the operations it fails, apart from its holds and empties", () => {
  const text = "# fixture: subscriber\n# empty: Flow\n# fail: CheckAuthAndAccess, RefreshToken\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(flowFails(text), ["CheckAuthAndAccess", "RefreshToken"]);
  assert.deepEqual(flowEmpties(text), ["Flow"]);
  assert.deepEqual(flowHolds(text), []);
  assert.deepEqual(flowFails("# fixture: subscriber\nappId: x\n---\n- launchApp\n"), []);
});

test("a reference/rn checkout behind the pinned commit is stale; the pinned one and an export aren't", () => {
  const root = mkdtempSync(join(tmpdir(), "stale-ref-"));
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).stdout.trim();
  const rn = join(root, "reference/rn");
  mkdirSync(rn, { recursive: true });
  git(rn, "init", "-q");
  git(rn, "commit", "-q", "--allow-empty", "-m", "old freeze");
  const old = git(rn, "rev-parse", "HEAD");
  git(rn, "commit", "-q", "--allow-empty", "-m", "new freeze");
  const pinned = git(rn, "rev-parse", "HEAD");
  git(root, "init", "-q");
  git(root, "update-index", "--add", "--cacheinfo", `160000,${pinned},reference/rn`);
  git(root, "commit", "-q", "-m", "pin");
  assert.equal(staleReference(root), null);
  git(rn, "checkout", "-q", old);
  assert.match(staleReference(root) ?? "", /not the pinned .*git submodule update reference\/rn/);
  writeFileSync(join(rn, ".rn2native-export"), `${pinned}\n`);
  assert.equal(staleReference(root), null);
});

test("a flow's fixture comes from the flow's own checkout, else the main one", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-fixtures-"));
  const root = join(dir, "main");
  mkdirSync(join(root, "shared/e2e/fixtures"), { recursive: true });
  writeFileSync(join(root, "shared/e2e/fixtures/subscriber.json"), "{}");
  const worktree = join(dir, "main/.worktrees/a.b");
  mkdirSync(join(worktree, "shared/e2e/fixtures"), { recursive: true });
  mkdirSync(join(worktree, "shared/e2e/checkpoints/a.b"), { recursive: true });
  writeFileSync(join(worktree, "shared/e2e/fixtures/no-progress.json"), "{}");
  const flow = join(worktree, "shared/e2e/checkpoints/a.b/c.yaml");
  assert.deepEqual(fixtureSource("subscriber", flow, root), { kind: "own", path: join(root, "shared/e2e/fixtures/subscriber.json") });
  assert.deepEqual(fixtureSource("no-progress", flow, root), { kind: "own", path: join(worktree, "shared/e2e/fixtures/no-progress.json") });
  assert.deepEqual(fixtureSource("nowhere", flow, root), { kind: "missing" });
});

test("the seed's control comes from the run's mocks and the flow's headers", () => {
  assert.deepEqual(runControl(["--clock", "2026-11-07T08:00:00Z", "--access", "premium", "--backup", "empty"], ["Flow"], [], ["Login"]), {
    clock: "2026-11-07T08:00:00Z",
    mocks: { access: "premium", backup: "empty", hold: ["Flow"], fail: ["Login"] },
  });
  assert.deepEqual(runControl(["--clock", "x"], [], [], []), { clock: "x", mocks: undefined });
  assert.throws(() => runControl(["--backup", "full"], [], [], []), /--backup takes "empty"/);
});

test("a flow's `# backup: empty` joins the run's mocks unless the run sets a backup", () => {
  const flow = "# fixture: subscriber-restore\n# backup: empty\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(withFlowMocks(["--clock", "2026-11-07T08:00:00Z"], flow), ["--clock", "2026-11-07T08:00:00Z", "--backup", "empty"]);
  assert.deepEqual(withFlowMocks(["--backup", "empty"], flow), ["--backup", "empty"]);
  assert.deepEqual(withFlowMocks(["--clock", "x"], "appId: x\n---\n- launchApp\n"), ["--clock", "x"]);
  assert.equal(flowBackup("# backup: full\n"), null);
});

test("the sign-in finds the progress of the fixture the run seeds", () => {
  assert.deepEqual(signInArgs("emulator-5554", [], "/f/subscriber.json"), ["app", "sign-in", "--device", "emulator-5554", "--progress", "/f/subscriber.json"]);
  const flow = join(process.cwd(), "shared/e2e/flows/app-launch.yaml");
  // No `# fixture:` line: the baseline fixture.
  assert.match(runFixture("appId: x\n---\n- launchApp\n", flow) ?? "", /shared\/e2e\/fixtures\/subscriber\.json$/);
  assert.equal(runFixture("# fixture: no-such-fixture\n- launchApp\n", flow), undefined);
});
