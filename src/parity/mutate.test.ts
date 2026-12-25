// node --test src/parity/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { comparePersisted } from "./compare.ts";
import { catchRates, seedMutations } from "./mutate.ts";
import { projectRnPersisted } from "./project-rn-state.ts";

const progressFile = (rows: Array<[id: number, day: number]>) =>
  JSON.stringify({
    user: { shownAppGuide: true, shownExerciseGuide: true },
    manualProgress: [],
    protocolProgress: rows.map(([id, day]) => ({ id, entity_id: day, entity_model: "protocol_day", parent_id: 4, finished: 1 })),
    assementResults: [{ id: 1762093723, assessment_id: 1, finished: 1, score: 53, date: "2025-11-02" }],
    awards: [{ award_identifier: "hip", award_success: 1, award_success_date: "2024-09-18" }],
    streaks: [{ streak_identifier: "day_streak", streak_count: 1, last_attempt: "2026-11-07", streak_record: 1 }],
  });
const dump = (rows: Array<[number, number]>) => ({
  format: "rn2native-legacy-state/1",
  mmkv: { user_progress_34820: { type: "string", value: progressFile(rows) }, user_token: { type: "string", value: "JWT <redacted-jwt>" } },
});

// A protocol day completed: Today, then the celebration, which records progress and backs it up.
const writeRun = (dir: string, progressIds: Array<[number, number]>) => {
  const state = (route: string) => ({ route: { current: route }, stores: { user: { id: 34820, accessLevel: "activeSubscriber", romStrongAccess: true } } });
  const checkpoint = (name: string, route: string, trace: object[]) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "state.json"), JSON.stringify(state(route)));
    writeFileSync(join(dir, name, "trace.jsonl"), trace.map((line) => JSON.stringify(line)).join("\n") + "\n");
  };
  checkpoint("01-TodayIndex", "todayIndex", [{ operationName: "Flows", operationType: "query", route: "todayIndex", variables: { startDate: ">=2026-11-06" }, errors: null }]);
  checkpoint("02-ProtocolDayCelebration", "protocolDayCelebration", [
    { operationName: "BackupProgress", operationType: "mutation", route: "protocolDayCelebration", variables: { progressBackup: "{}" }, errors: null },
  ]);
  writeFileSync(join(dir, "persisted.json"), JSON.stringify(dump(progressIds)));
  return dir;
};

test("the persisted projection is the progress file without its timestamp ids", () => {
  const persisted = projectRnPersisted(dump([[1800000001, 1]]));
  assert.deepEqual(Object.keys(persisted.users), ["34820"]);
  assert.deepEqual(persisted.users["34820"].protocol, ["protocol_day:1"]);
  assert.deepEqual(persisted.users["34820"].awards, ["hip"]);
  assert.equal(persisted.users["34820"].shownAppGuide, true);
  assert.deepEqual(comparePersisted(dump([[1800000001, 1]]), dump([[1900000000, 1]])), [], "ids differ, rows don't");
  assert.deepEqual(comparePersisted(dump([[1800000001, 1]]), dump([])).map((f) => [f.id, f.path]), [["persisted-diff", "34820.protocol"]]);
});

test("every seeded state, trace and persisted-state mutation is caught by its comparator", () => {
  const root = mkdtempSync(join(tmpdir(), "parity-mutate-"));
  const a = writeRun(join(root, "a"), [[1800000001, 1]]);
  const b = writeRun(join(root, "b"), [[1800000099, 1]]);
  const results = seedMutations(a, b);
  assert.deepEqual(
    results.map((r) => [r.id, r.outcome, r.reportedBy]),
    [
      ["invert-access-row", "caught", ["state-diff"]],
      ["drop-graphql-variable", "caught", ["trace-diff"]],
      ["mutation-sent-twice", "caught", ["trace-diff"]],
      ["skip-progress-write", "caught", ["persisted-diff"]],
    ],
  );
  assert.deepEqual(catchRates(results), {
    "state-diff": { caught: 1, applicable: 1 },
    "trace-diff": { caught: 2, applicable: 2 },
    "persisted-diff": { caught: 1, applicable: 1 },
  });
});

test("a mutation the run gives no material for is not applicable, not caught", () => {
  const root = mkdtempSync(join(tmpdir(), "parity-mutate-"));
  const a = writeRun(join(root, "a"), []);
  const b = writeRun(join(root, "b"), []);
  const skip = seedMutations(a, b).find((r) => r.id === "skip-progress-write")!;
  assert.equal(skip.outcome, "caught", "the assessment result is still a row to drop");
  writeFileSync(join(b, "persisted.json"), JSON.stringify({ format: "rn2native-legacy-state/1", mmkv: {} }));
  writeFileSync(join(a, "persisted.json"), JSON.stringify({ format: "rn2native-legacy-state/1", mmkv: {} }));
  assert.equal(seedMutations(a, b).find((r) => r.id === "skip-progress-write")!.outcome, "not-applicable");
});
