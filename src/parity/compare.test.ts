// node --test src/parity/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type TraceOp, compareState, compareTrace, normalizeJsonDocument, normalizeTrace } from "./compare.ts";
import { projectRnState } from "./project-rn-state.ts";

// Shaped like the RN probe's state.json (app/services/parity-probe), already redacted.
const rnState = () => ({
  sequence: 12,
  reason: "navigation",
  time: "2026-11-07T08:00:02.770Z",
  route: { current: "manualDay", path: ["bottomStack", "mobilityStack", "manualDay"], tree: [] },
  stores: {
    user: {
      id: 34820,
      email: "<redacted>",
      firstName: "<redacted>",
      accessLevel: "activeSubscriber",
      isTestUser: false,
      measurementSystem: "metric",
      anatomicModel: "male",
      videoMode: "adaptive",
      shownAppGuide: true,
      shownExerciseGuide: true,
      shownAssessmentGuide: false,
      usePicturesForMarketing: false,
      receiveMarketingEmails: true,
      reminders: { time: "07:30", monday: true, tuesday: false, wednesday: true, thursday: false, friday: false, saturday: false, sunday: false },
      romStrongAccess: true,
      liftersManualAccess: false,
      protocolSnatchAccess: true,
      jwtExpiresAt: 1790000000000,
      awards: [
        { award_identifier: "knees", award_success: 1, award_success_date: "2026-01-02" },
        { award_identifier: "ankle", award_success: 1, award_success_date: "2025-11-02" },
        { award_identifier: "focused", award_success: 0, award_success_date: null },
      ],
      streaks: [{ streak_identifier: "day_streak", streak_count: 3, last_attempt: "2026-11-06", streak_record: 9 }],
    },
    manualStore: {
      manuals: { count: 4 },
      manualDays: { count: 120 },
      manualDayExercises: { count: 6 },
      manualUserProgress: [
        { id: 1759072370, entity_id: 82, entity_model: "manual_day", parent_id: 4, finished: 1 },
        { id: 1756492883, entity_id: 81, entity_model: "manual_day", parent_id: 4, finished: 1 },
        { id: 1756492990, entity_id: 83, entity_model: "manual_day", parent_id: 4, finished: 0 },
      ],
      selectedManualId: 1,
      selectedManualDay: 1,
      selectedManualDayId: 7,
    },
    protocolStore: { protocols: { count: 5 }, protocolUserProgress: [], selectedProtocolId: 1, selectedProtocolDayId: 1 },
    exerciseStore: { exercises: { count: 412 }, selectedExerciseId: 55, currentSet: 1 },
    flowStore: { flows: { count: 3 }, selectedFlowId: 0 },
    assessmentStore: {
      assessments: { count: 6 },
      results: [
        { id: 1762093800, assessment_id: 2, score: 61, date: "2026-01-02", finished: 1 },
        { id: 1762000000, assessment_id: 1, score: 53, date: "2025-11-02", finished: 1 },
      ],
      latestResult: { id: 0, assessment_id: 0, score: 0, date: "2021-11-01" },
      selectedAssessmentId: 1,
      selectedResultId: 0,
    },
    ephermalStore: {
      videoCurrentTime: 12.4,
      videoDuration: 40,
      videoPaused: false,
      timerRunning: true,
      timerCountdown: 25,
      autoPlay: true,
      showCaption: false,
      isInitialAppLoad: false,
      assessment: { progress: [] },
    },
  },
});

test("projects the RN probe state to rn2native-parity-state/1", () => {
  const state = projectRnState(rnState());
  assert.equal(state.route, "manualDay");
  assert.deepEqual(state.session, { signedIn: true, userId: 34820, accessLevel: "activeSubscriber", isTestUser: false });
  assert.deepEqual(state.access.manuals, { weightlifting: false, romStrong: true, everydayAthlete: false, runners: false });
  assert.equal(state.access.protocols.snatch, true);
  assert.deepEqual(state.settings.reminders, { time: "07:30", days: ["monday", "wednesday"] });
  assert.deepEqual(state.progress.manual, ["manual_day:81", "manual_day:82"], "finished only, ids dropped, sorted");
  assert.deepEqual(state.progress.awards, ["ankle", "knees"], "achieved only, sorted");
  assert.deepEqual(state.progress.assessments.map((r) => r.date), ["2025-11-02", "2026-01-02"]);
  assert.equal(state.progress.latestAssessment, null, "RN's id-0 placeholder means none");
  assert.deepEqual(state.progress.streaks, { day_streak: { count: 3, record: 9, lastAttempt: "2026-11-06" } });
  assert.deepEqual(state.playback, { videoPaused: false, timerRunning: true, timerCountdown: null, autoPlay: true, showCaption: false }, "no timer on manualDay");
  const onExercise = rnState();
  onExercise.route.current = "exerciseMultiple";
  assert.equal(projectRnState(onExercise).playback.timerCountdown, 25);
  assert.equal(state.assessmentInProgress, null);
  assert.deepEqual(state.content, { flows: 3, unloadedTables: 0 }, "bundled table counts depend on device history, so only Craft's flows are compared");
  assert.equal(state.selection.assessmentResult, null, "no result open");
  assert.equal(state.selection.exerciseId, null, "manualDay doesn't read the selected exercise");
  assert.equal(projectRnState(onExercise).selection.exerciseId, 55);
});

test("two RN runs differing only in volatile values compare equal (null test)", () => {
  const a = rnState();
  const b = rnState();
  b.sequence = 40;
  b.time = "2026-11-07T08:01:00.000Z";
  b.stores.ephermalStore.videoCurrentTime = 31.9;
  b.stores.user.jwtExpiresAt = 1790000099999;
  b.stores.manualStore.manualUserProgress.reverse().forEach((row, i) => (row.id = 1800000000 + i));
  assert.deepEqual(compareState(a, b), []);
});

test("the open assessment result is named by content, not by its timestamp id", () => {
  const a = rnState();
  a.stores.assessmentStore.selectedResultId = 1762093800;
  const b = rnState();
  b.stores.assessmentStore.results[0].id = 1799999999;
  b.stores.assessmentStore.selectedResultId = 1799999999;
  assert.deepEqual(projectRnState(a).selection.assessmentResult, { assessmentId: 2, score: 61, date: "2026-01-02" });
  assert.deepEqual(compareState(a, b), []);
});

test("a paused timer may be a couple of seconds apart, no more", () => {
  const at = (countdown: number) => {
    const state = rnState();
    state.route.current = "exerciseSingle";
    state.stores.ephermalStore.timerCountdown = countdown;
    return state;
  };
  assert.deepEqual(compareState(at(7), at(6)), []);
  assert.deepEqual(compareState(at(7), at(5)), []);
  assert.deepEqual(compareState(at(10), at(5)).map((f) => f.path), ["playback.timerCountdown"]);
});

test("state diffs name the field and both values", () => {
  const b = rnState();
  b.stores.user.accessLevel = "noPurchase";
  b.stores.manualStore.manualUserProgress.pop();
  b.stores.manualStore.manualUserProgress.pop();
  const failures = compareState(rnState(), b);
  assert.deepEqual(
    failures.map((f) => f.path),
    ["progress.manual", "session.accessLevel"],
  );
  assert.equal(failures[1].expected, "activeSubscriber");
  assert.equal(failures[1].actual, "noPurchase");
});

test("a native probe's rn2native-parity-state/1 compares against projected RN state", () => {
  const native = projectRnState(rnState());
  assert.deepEqual(compareState(rnState(), native), []);
});

const trace = (...lines: object[]) => lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
const op = (operationName: string, route: string, variables: object = {}, errors: unknown = null) => ({
  operationName,
  operationType: ["BackupProgress", "AccessLevel"].includes(operationName) ? "mutation" : "query",
  route,
  variables,
  data: { anything: Math.random() },
  errors,
});
const backup = (ids: number[]) =>
  JSON.stringify({
    manualProgress: ids.map((id, i) => ({ id, entity_id: 81 + i, entity_model: "manual_day", parent_id: 4, finished: 1 })),
    streaks: [{ streak_identifier: "day_streak", streak_count: 3 }],
  });

test("trace normalization strips timestamps, response data and backup record ids", () => {
  const rules = { traceVariables: {}, traceJsonVariables: { BackupProgress: { progressBackup: { unordered_lists: ["manualProgress"], drop_keys: ["id"] } } } };
  const a = normalizeTrace(trace(
    op("Flows", "todayIndex", { startDate: ">=2026-11-06", sentAt: "2026-11-07T08:00:02.770Z" }),
    op("BackupProgress", "manualDayCelebration", { progressBackup: backup([1756492883, 1759072370]) }),
  ), [], rules);
  const b = normalizeTrace(trace(
    op("Flows", "todayIndex", { startDate: ">=2026-11-06", sentAt: "2026-11-07T09:12:00Z" }),
    op("BackupProgress", "manualDayCelebration", { progressBackup: backup([1800000001, 1800000002]) }),
  ), [], rules);
  assert.deepEqual(compareTrace(a, b), []);
  assert.equal((a[0].variables as any).sentAt, "<timestamp>");
  assert.equal((a[0].variables as any).startDate, ">=2026-11-06", "dates without a time stay");
});

test("backup rows match whatever order each platform writes their keys in", () => {
  // RN writes a result's score before its date; native writes keys sorted. The same two rows
  // must sort the same way on both sides.
  const rows = (rnOrder: boolean) =>
    JSON.stringify({
      assementResults: [
        { id: 1, date: "2026-11-01T08:00:00Z", score: 71 },
        { id: 2, date: "2026-11-07T08:00:00Z", score: 50 },
      ].map(({ id, date, score }) => (rnOrder ? { id, score, date } : { date, id, score })),
    });
  // parity-ignore.json "traceJsonVariables": {"BackupProgress": {"progressBackup": rule}}
  const rule = { unordered_lists: ["assementResults"], drop_keys: ["id"] };
  assert.deepEqual(normalizeJsonDocument(rows(true), rule), normalizeJsonDocument(rows(false), rule));
  assert.deepEqual(normalizeJsonDocument(rows(true), rule), { assementResults: [{ date: "<timestamp>", score: 50 }, { date: "<timestamp>", score: 71 }] });
  assert.equal(normalizeJsonDocument("not json", rule), "not json");
});

test("an HTTP request is an operation: named by its endpoint, else by method and path; GET reads", () => {
  const endpoints = [{ name: "User", method: "GET", path: "/users/:id" }];
  const [named, unnamed, write, failed] = normalizeTrace(
    trace(
      { kind: "http", method: "get", url: "https://api.example.com/users/42?full=1&a=2", route: "profile", status: 200 },
      { kind: "http", method: "GET", url: "/posts/9f1c2d3e4b5a69788796a5b4c3d2e1f0/comments/", route: "post" },
      { kind: "http", method: "POST", url: "/posts", body: { title: "Hi", at: "2026-11-07T08:00:00Z" }, route: "compose" },
      { kind: "http", method: "DELETE", path: "/posts/7", status: 404, route: "post", mocked: true },
    ),
    endpoints,
  );
  assert.deepEqual(named, { operationName: "User", operationType: "query", route: "profile", variables: { params: { id: "42" }, query: { a: "2", full: "1" } }, errors: false, mocked: false });
  assert.equal(unnamed.operationName, "GET /posts/:id/comments");
  assert.deepEqual([write.operationName, write.operationType, write.variables], ["POST /posts", "mutation", { body: { at: "<timestamp>", title: "Hi" } }]);
  assert.deepEqual([failed.operationName, failed.errors, failed.mocked], ["DELETE /posts/:id", true, true]);
  // A GraphQL line in the same trace stays as it is.
  assert.equal(normalizeTrace(trace(op("Viewer", "home")), endpoints)[0].operationName, "Viewer");
});

test("trace diffs catch counts, order, routes, variables and errors", () => {
  const reference = normalizeTrace(trace(op("CheckAuthAndAccess", "todayIndex"), op("Flows", "todayIndex", { startDate: ">=2026-11-06" })));
  const sentTwice = normalizeTrace(trace(op("CheckAuthAndAccess", "todayIndex"), op("Flows", "todayIndex", { startDate: ">=2026-11-06" }), op("Flows", "todayIndex", { startDate: ">=2026-11-06" })));
  assert.deepEqual(compareTrace(reference, sentTwice).map((f) => f.message), ["Flows sent 2 times, expected 1"]);

  // Queries one screen sends together arrive in either order.
  const raced = normalizeTrace(trace(op("Flows", "todayIndex", { startDate: ">=2026-11-06" }), op("CheckAuthAndAccess", "todayIndex")));
  assert.deepEqual(compareTrace(reference, raced), []);
  // A mutation or another route still fixes the order.
  const saved = normalizeTrace(trace(op("CheckAuthAndAccess", "todayIndex"), op("BackupProgress", "todayIndex")));
  const savedFirst = normalizeTrace(trace(op("BackupProgress", "todayIndex"), op("CheckAuthAndAccess", "todayIndex")));
  assert.match(compareTrace(saved, savedFirst)[0].message, /order differs/);
  // A mutation answered during a run of queries is a follow-up to one of them: the access check's
  // AccessLevel update lands before or after the Flow response, in any of the three places.
  const synced = normalizeTrace(trace(op("CheckAuthAndAccess", "bottomStack"), op("AccessLevel", "todayIndex"), op("Flow", "bottomStack")));
  const syncedLater = normalizeTrace(trace(op("Flow", "bottomStack"), op("CheckAuthAndAccess", "bottomStack"), op("AccessLevel", "todayIndex")));
  const syncedLast = normalizeTrace(trace(op("CheckAuthAndAccess", "bottomStack"), op("Flow", "bottomStack"), op("AccessLevel", "todayIndex")));
  assert.deepEqual(compareTrace(synced, syncedLater), []);
  assert.deepEqual(compareTrace(synced, syncedLast), []);
  // It still follows its own query: the mutation answered before the access check is a different trace.
  const updatedFirst = normalizeTrace(trace(op("AccessLevel", "todayIndex"), op("CheckAuthAndAccess", "bottomStack"), op("Flow", "bottomStack")));
  assert.match(compareTrace(synced, updatedFirst)[0].message, /order differs/);
  const routed = normalizeTrace(trace(op("CheckAuthAndAccess", "login"), op("Flows", "todayIndex")));
  const routedSwapped = normalizeTrace(trace(op("Flows", "todayIndex"), op("CheckAuthAndAccess", "login")));
  assert.match(compareTrace(routed, routedSwapped)[0].message, /order differs/);

  const elsewhere = normalizeTrace(trace(op("CheckAuthAndAccess", "menuIndex"), op("Flows", "todayIndex", { startDate: ">=2026-11-07" }, [{ message: "boom" }])));
  assert.deepEqual(compareTrace(reference, elsewhere).map((f) => f.path), ["[0].route", "[1].errors", "[1].variables"]);

  const mocked = normalizeTrace(trace({ ...op("CheckAuthAndAccess", "todayIndex"), mocked: true }, op("Flows", "todayIndex", { startDate: ">=2026-11-06" })));
  assert.deepEqual(compareTrace(reference, mocked).map((f) => f.path), ["[0].mocked"], "a mocked response only matches a mocked one");
});

test("the CLI prints rn2native-result/1 and exits by status", () => {
  const dir = mkdtempSync(join(tmpdir(), "parity-compare-"));
  const capture = (name: string, state: object, lines: string) => {
    const path = join(dir, name);
    execFileSync("mkdir", ["-p", path]);
    writeFileSync(join(path, "state.json"), JSON.stringify(state));
    writeFileSync(join(path, "trace.jsonl"), lines);
    return path;
  };
  const changed = rnState();
  changed.stores.user.accessLevel = "manualOnly";
  const lines = trace(op("CheckAuthAndAccess", "todayIndex"));
  const rn = capture("rn", rnState(), lines);
  const same = capture("same", rnState(), lines);
  const other = capture("other", changed, lines);
  const run = (a: string, b: string) => {
    try {
      return { code: 0, out: JSON.parse(execFileSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(import.meta.dirname, "compare.ts"), a, b], { encoding: "utf8" })) };
    } catch (error: any) {
      return { code: error.status as number, out: JSON.parse(error.stdout) };
    }
  };
  assert.deepEqual([run(rn, same).code, run(rn, same).out.status], [0, "PASS"]);
  const fail = run(rn, other);
  assert.deepEqual([fail.code, fail.out.status, fail.out.failures[0].path], [1, "FAIL", "session.accessLevel"]);
  const invalid = run(rn, join(dir, "missing"));
  assert.deepEqual([invalid.code, invalid.out.status, invalid.out.failures[0].id], [2, "INVALID", "probe-empty"]);
});

test("subset traces: what native sent must be among RN's requests, in order", () => {
  const op = (operationName: string, route: string, variables: object = {}) =>
    ({ operationName, operationType: "query", route, variables, errors: false, mocked: false }) as const;
  const rn = [op("CheckAuthAndAccess", "bottomStack"), op("Flow", "bottomStack", { endDate: "<=2026-11-15" }), op("Flow", "todayIndex")];
  // The today.index skeleton: RN's second Flow comes from access sync, a later checkpoint.
  assert.deepEqual(compareTrace(rn, rn.slice(0, 2), "subset"), []);
  assert.deepEqual(compareTrace(rn, rn.slice(0, 2)).map((f) => f.message), ["Flow sent 1 times, expected 2"]);
  // A request RN didn't send, or sent with other variables, still fails.
  const extra = compareTrace(rn, [...rn.slice(0, 2), op("Assessments", "todayIndex")], "subset");
  assert.deepEqual(extra.map((f) => f.message), ["[2] Assessments on todayIndex: RN sent no such request"]);
  const changed = compareTrace(rn, [op("CheckAuthAndAccess", "bottomStack"), op("Flow", "bottomStack", { endDate: "<=2026-11-16" })], "subset");
  assert.equal(changed.length, 1);
  assert.match(changed[0].message, /different route, variables or order/);
  // Each RN request matches at most once.
  assert.equal(compareTrace(rn, [rn[0], rn[0]], "subset").length, 1);
});

test("a one-item list variable equals its plain value (GraphQL list coercion)", () => {
  const line = (variables: object) => `${JSON.stringify({ operationName: "Flow", operationType: "query", route: "bottomStack", variables })}\n`;
  const rn = normalizeTrace(line({ startDate: ">=2026-11-06", endDate: "<=2026-11-15" }));
  assert.deepEqual(compareTrace(rn, normalizeTrace(line({ startDate: [">=2026-11-06"], endDate: ["<=2026-11-15"] }))), []);
  // Longer lists and lists of objects keep their shape.
  assert.equal(compareTrace(rn, normalizeTrace(line({ startDate: ">=2026-11-06", endDate: ["<=2026-11-15", "x"] }))).length, 1);
  assert.deepEqual(normalizeTrace(line({ ids: [{ id: 1 }] }))[0].variables, { ids: [{ id: 1 }] });
});

test("operations a fix decision dedupes are compared as sent once", () => {
  const op = (operationName: string, route = "r"): TraceOp => ({ operationName, operationType: "query", route, variables: {}, errors: false, mocked: false });
  const rn = [op("Viewer", "initialise"), op("Flow"), op("CheckAuthAndAccess"), op("Viewer", "todayIndex"), op("CheckAuthAndAccess")];
  const native = [op("Viewer", "initialise"), op("Flow"), op("CheckAuthAndAccess")];
  assert.deepEqual(compareTrace(rn, native).map((f) => f.message).sort(), ["CheckAuthAndAccess sent 1 times, expected 2", "Viewer sent 1 times, expected 2"]);
  assert.deepEqual(compareTrace(rn, native, "exact", ["Viewer", "CheckAuthAndAccess"]), []);
  // Only the named operations: a missing Flow still fails.
  assert.equal(compareTrace(rn, native.slice(0, 1).concat(native.slice(2)), "exact", ["Viewer", "CheckAuthAndAccess"])[0]?.message, "Flow sent 0 times, expected 1");
});

test("state paths a fix decision differs on are left out of the state diff, and only those", () => {
  const state = (videoPaused: boolean, timerRunning: boolean) => ({ schema: "rn2native-parity-state/1", playback: { videoPaused, timerRunning } });
  assert.deepEqual(compareState(state(true, true), state(false, true)).map((f) => f.path), ["playback.videoPaused"]);
  assert.deepEqual(compareState(state(true, true), state(false, true), undefined, ["playback.videoPaused"]), []);
  assert.deepEqual(compareState(state(true, true), state(false, false), undefined, ["playback.videoPaused"]).map((f) => f.path), ["playback.timerRunning"]);
});

test("subset traces: a request the flow mocks is the checkpoint's own, so native must send it", () => {
  const op = (operationName: string, route: string, mocked = false) =>
    ({ operationName, operationType: "mutation", route, variables: {}, errors: false, mocked }) as const;
  const rn = [op("Viewer", "login"), op("Authenticate", "login", true)];
  const missing = compareTrace(rn, [op("Viewer", "login")], "subset");
  assert.deepEqual(missing.map((f) => [f.id, f.path]), [["trace-missing", "Authenticate"]]);
  assert.match(missing[0].message, /Authenticate sent 0 times, expected 1/);
  assert.deepEqual(compareTrace(rn, [op("Authenticate", "login", true)], "subset"), [], "an unmocked request RN sent may still wait for a later checkpoint");
});

test("a variable a fix decision lists as empty-is-absent compares as absent only when empty", () => {
  const op = (variables: Record<string, unknown>): TraceOp => ({ operationName: "ForgottenPassword", operationType: "mutation", route: "forgotPassword", variables, errors: false, mocked: false });
  // RN leaves the untouched field's email out; native sends "".
  assert.equal(compareTrace([op({})], [op({ email: "" })]).length, 1);
  assert.deepEqual(compareTrace([op({})], [op({ email: "" })], "exact", [], ["ForgottenPassword.email"]), []);
  // A typed address is still compared.
  assert.equal(compareTrace([op({ email: "a@b.c" })], [op({ email: "x@y.z" })], "exact", [], ["ForgottenPassword.email"]).length, 1);
  assert.equal(compareTrace([op({})], [op({ email: "a@b.c" })], "exact", [], ["ForgottenPassword.email"]).length, 1);
});
