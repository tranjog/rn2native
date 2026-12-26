// node --test src/parity/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";

import { infraCause } from "../cli/maestro.ts";
import { compareRuns, fixtureSource, runControl, runFixture, signInArgs, traceWindow, withFlowMocks } from "./run.ts";
import { FIXTURE } from "../testing.ts";
import { arrivalScreen, flowBackup, flowEmpties, flowFails, flowHolds, segmentFlow } from "./segment.ts";

const FLOWS = join(FIXTURE, "shared/e2e/flows");

test("arrival assertions on a screen root are checkpoint boundaries, by the project's pattern", () => {
  const pattern = /^([A-Za-z]+)_Screen$/;
  assert.equal(arrivalScreen({ extendedWaitUntil: { visible: { id: "Orders_Screen" }, timeout: 15000 } }, pattern), "Orders");
  assert.equal(arrivalScreen({ assertVisible: { id: "Login_Screen" } }, pattern), "Login");
  assert.equal(arrivalScreen({ assertVisible: "Register_Screen" }, pattern), "Register");
  assert.equal(arrivalScreen({ extendedWaitUntil: { visible: { id: "Orders_ItemCard_2" } } }, pattern), null);
  assert.equal(arrivalScreen({ tapOn: { id: "Orders_Screen" } }, pattern), null);
  assert.equal(arrivalScreen({ assertVisible: "CartScreen" }, /^([A-Za-z0-9]+)Screen$/), "Cart");
  assert.equal(arrivalScreen({ assertVisible: "Login_Screen" }, null), null, "no pattern: no arrival screens");
});

test("task-complete splits at every screen it asserts, launch first", () => {
  const path = join(FLOWS, "task-complete.yaml");
  const segments = segmentFlow(readFileSync(path, "utf8"), path);
  assert.deepEqual(
    segments.map((s) => s.checkpoint),
    ["TimelineIndex", "TaskList", "Task", "TaskDone", "TaskList"],
  );
  assert.match(segments[0].yaml, /^# fixture: signed-in\n/, "the first segment seeds the fixture");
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
  const state = (accessLevel: string) => ({ route: { current: "timelineIndex" }, stores: { user: { id: 1, accessLevel } } });
  const run = (name: string, checkpoints: Array<[string, object]>) => {
    checkpoints.forEach(([cp, s], i) => {
      const cpDir = join(dir, name, `${String(i + 1).padStart(2, "0")}-${cp}`);
      mkdirSync(cpDir, { recursive: true });
      writeFileSync(join(cpDir, "state.json"), JSON.stringify(s));
      writeFileSync(join(cpDir, "trace.jsonl"), "");
    });
    return join(dir, name);
  };
  const a = run("a", [["TimelineIndex", state("member")], ["MenuIndex", state("member")]]);
  const b = run("b", [["TimelineIndex", state("member")], ["MenuIndex", state("member")]]);
  const c = run("c", [["TimelineIndex", state("member")], ["MenuIndex", state("free")]]);
  const d = run("d", [["TimelineIndex", state("member")]]);
  assert.deepEqual(compareRuns(a, b), []);
  assert.deepEqual(compareRuns(a, c).map((f) => f.path), ["02-MenuIndex/stores.user.accessLevel"]);
  assert.equal(compareRuns(a, d)[0].id, "checkpoint-mismatch");
  // Before a feature's last checkpoint only the route and requests count.
  assert.deepEqual(compareRuns(a, c, "route-trace"), []);
  const e = run("e", [["TimelineIndex", state("member")], ["MenuIndex", { ...state("member"), route: { current: "menuSettings" } }]]);
  assert.deepEqual(compareRuns(a, e, "route-trace").map((f) => f.path), ["02-MenuIndex/route.current"]);
  writeFileSync(join(c, "02-MenuIndex", "trace.jsonl"), `${JSON.stringify({ operationName: "Feed", operationType: "query", route: "bottomStack", variables: {} })}\n`);
  assert.deepEqual(compareRuns(a, c, "route-trace").map((f) => f.id), ["trace-diff"]);
  // Nor is persisted storage compared then.
  writeFileSync(join(a, "persisted.json"), JSON.stringify({ schema: "rn2native-parity-persisted/1", users: {} }));
  assert.equal(compareRuns(a, b, "route-trace").length, 0);
  assert.equal(compareRuns(a, b)[0].id, "persisted-missing");
  // A capture on a screen another feature hasn't ported holds that screen's mount work: route and
  // requests only, and no persisted storage when the run ends there.
  const intro = (accessLevel: string) => ({ ...state(accessLevel), route: { current: "onboarding" } });
  const f = run("f", [["TimelineIndex", state("member")], ["end", intro("member")]]);
  const g = run("g", [["TimelineIndex", state("member")], ["end", intro("free")]]);
  writeFileSync(join(f, "persisted.json"), JSON.stringify({ schema: "rn2native-parity-persisted/1", users: {} }));
  // Compared in full, the end's state differs and g has no persisted storage.
  assert.deepEqual(compareRuns(f, g).map((x) => x.id), ["state-diff", "persisted-missing"]);
  assert.deepEqual(compareRuns(f, g, "full", [], [], ["Onboarding"]), []);
  // The route and requests still count there.
  writeFileSync(join(g, "02-end", "trace.jsonl"), `${JSON.stringify({ operationName: "Feed", operationType: "query", route: "bottomStack", variables: {} })}\n`);
  assert.deepEqual(compareRuns(f, g, "full", [], [], ["Onboarding"]).map((x) => x.id), ["trace-diff"]);
  const h = run("h", [["TimelineIndex", state("member")], ["end", { ...intro("member"), route: { current: "feedIndex" } }]]);
  assert.deepEqual(compareRuns(f, h, "full", [], [], ["Onboarding"]).map((x) => x.path), ["02-end/route.current"]);
});

test("a failed step decides FAIL even when the driver logged connection retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-debug-"));
  mkdirSync(join(dir, "flow"), { recursive: true });
  writeFileSync(join(dir, "maestro.log"), "xcTestDriverStatusCheck: Failed to connect to /127.0.0.1:58009\n");
  assert.equal(infraCause(["Assertion is false: id: TabBar_Timeline is visible"], "Failed to connect to /127.0.0.1:58009", dir), null);
  assert.equal(infraCause(["UNAVAILABLE: io exception"], "", dir), "driver");
  writeFileSync(join(dir, "maestro.log"), "DeviceServerDiedException\n");
  assert.equal(infraCause([], "some output", dir), "driver");
  writeFileSync(join(dir, "flow/hierarchy.json"), JSON.stringify({ text: "System UI isn't responding" }));
  assert.equal(infraCause(["Assertion is false: id: TabBar_Timeline is visible"], "x", dir), "system-dialog");
});

test("a flow's # hold: header names the operations it holds", () => {
  assert.deepEqual(flowHolds("# fixture: signed-in\n# hold: Feed, AccountAccess\nappId: x\n---\n- launchApp\n"), [
    "Feed",
    "AccountAccess",
  ]);
  assert.deepEqual(flowHolds("# fixture: signed-in\nappId: x\n---\n- launchApp\n"), []);
});

test("a flow's # empty: header names the operations it empties, apart from its holds", () => {
  const text = "# fixture: signed-in\n# hold: AccountAccess\n# empty: Feed\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(flowEmpties(text), ["Feed"]);
  assert.deepEqual(flowHolds(text), ["AccountAccess"]);
  assert.deepEqual(flowEmpties("# fixture: signed-in\nappId: x\n---\n- launchApp\n"), []);
});

test("a run's --backup empty mock reaches the sign-in", () => {
  assert.deepEqual(signInArgs("emulator-5554", ["--clock", "2026-11-07T08:00:00Z"]), ["app", "sign-in", "--device", "emulator-5554"]);
  assert.deepEqual(signInArgs("emulator-5554", ["--clock", "2026-11-07T08:00:00Z", "--backup", "empty", "--access", "free"]), [
    "app", "sign-in", "--device", "emulator-5554", "--backup", "empty",
  ]);
});

test("a flow's # fail: header names the operations it fails, apart from its holds and empties", () => {
  const text = "# fixture: signed-in\n# empty: Feed\n# fail: AccountAccess, RefreshToken\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(flowFails(text), ["AccountAccess", "RefreshToken"]);
  assert.deepEqual(flowEmpties(text), ["Feed"]);
  assert.deepEqual(flowHolds(text), []);
  assert.deepEqual(flowFails("# fixture: signed-in\nappId: x\n---\n- launchApp\n"), []);
});

test("a flow's fixture comes from the flow's own checkout, else the main one", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-fixtures-"));
  const root = join(dir, "main");
  mkdirSync(join(root, "shared/e2e/fixtures"), { recursive: true });
  writeFileSync(join(root, "shared/e2e/fixtures/signed-in.json"), "{}");
  const worktree = join(dir, "main/.worktrees/a.b");
  mkdirSync(join(worktree, "shared/e2e/fixtures"), { recursive: true });
  mkdirSync(join(worktree, "shared/e2e/checkpoints/a.b"), { recursive: true });
  writeFileSync(join(worktree, "shared/e2e/fixtures/no-progress.json"), "{}");
  const flow = join(worktree, "shared/e2e/checkpoints/a.b/c.yaml");
  assert.deepEqual(fixtureSource("signed-in", flow, root), { kind: "own", path: join(root, "shared/e2e/fixtures/signed-in.json") });
  assert.deepEqual(fixtureSource("no-progress", flow, root), { kind: "own", path: join(worktree, "shared/e2e/fixtures/no-progress.json") });
  assert.deepEqual(fixtureSource("nowhere", flow, root), { kind: "missing" });
});

test("the seed's control comes from the run's mocks and the flow's headers", () => {
  assert.deepEqual(runControl(["--clock", "2026-11-07T08:00:00Z", "--access", "premium", "--backup", "empty"], ["Feed"], [], ["Login"]), {
    clock: "2026-11-07T08:00:00Z",
    mocks: { access: "premium", backup: "empty", hold: ["Feed"], fail: ["Login"] },
  });
  assert.deepEqual(runControl(["--clock", "x"], [], [], []), { clock: "x", mocks: undefined });
  assert.throws(() => runControl(["--backup", "full"], [], [], []), /--backup takes "empty"/);
});

test("a flow's `# backup: empty` joins the run's mocks unless the run sets a backup", () => {
  const flow = "# fixture: signed-in-restore\n# backup: empty\nappId: x\n---\n- launchApp\n";
  assert.deepEqual(withFlowMocks(["--clock", "2026-11-07T08:00:00Z"], flow), ["--clock", "2026-11-07T08:00:00Z", "--backup", "empty"]);
  assert.deepEqual(withFlowMocks(["--backup", "empty"], flow), ["--backup", "empty"]);
  assert.deepEqual(withFlowMocks(["--clock", "x"], "appId: x\n---\n- launchApp\n"), ["--clock", "x"]);
  assert.equal(flowBackup("# backup: full\n"), null);
});

test("the sign-in finds the progress of the fixture the run seeds", () => {
  assert.deepEqual(signInArgs("emulator-5554", [], "/f/signed-in.json"), ["app", "sign-in", "--device", "emulator-5554", "--progress", "/f/signed-in.json"]);
  const flow = join(process.cwd(), "shared/e2e/flows/app-launch.yaml");
  // No `# fixture:` line: the baseline fixture.
  assert.match(runFixture("appId: x\n---\n- launchApp\n", flow) ?? "", /shared\/e2e\/fixtures\/signed-in\.json$/);
  assert.equal(runFixture("# fixture: no-such-fixture\n- launchApp\n", flow), undefined);
});
