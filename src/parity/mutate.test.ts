// node --test src/parity/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { comparePersisted } from "./compare.ts";
import { catchRates, seedMutations } from "./mutate.ts";

// Raw RN storage: a user's stored data is a JSON document in one key, as apps commonly keep it.
const userData = (rows: Array<[id: number, item: number]>) =>
  JSON.stringify({ settings: { darkMode: true }, orders: rows.map(([id, item]) => ({ id, item, paid: 1 })), favourites: ["sku:9"] });
const dump = (rows: Array<[number, number]>) => ({
  schema: "rn2native-storage/1",
  kind: "mmkv",
  stores: { "mmkv.default": { user_data: { type: "string", value: userData(rows) }, session: { type: "string", value: "<redacted>" } } },
});

// An order placed: home, then the confirmation, which saves it and sends it.
const writeRun = (dir: string, rows: Array<[number, number]>) => {
  const state = (route: string) => ({ route: { current: route }, stores: { user: { id: 7, plan: "pro", canOrder: true } } });
  const checkpoint = (name: string, route: string, trace: object[]) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "state.json"), JSON.stringify(state(route)));
    writeFileSync(join(dir, name, "trace.jsonl"), trace.map((line) => JSON.stringify(line)).join("\n") + "\n");
  };
  checkpoint("01-Home", "home", [{ operationName: "Products", operationType: "query", route: "home", variables: { first: 20 }, errors: null }]);
  checkpoint("02-OrderConfirmed", "orderConfirmed", [
    { operationName: "PlaceOrder", operationType: "mutation", route: "orderConfirmed", variables: { items: "[]" }, errors: null },
  ]);
  writeFileSync(join(dir, "persisted.json"), JSON.stringify(dump(rows)));
  return dir;
};

test("stored data compares inside its JSON documents", () => {
  assert.deepEqual(comparePersisted(dump([[1, 1]]), dump([[1, 1]])), []);
  assert.equal(comparePersisted(dump([[1, 1]]), dump([]))[0]?.id, "persisted-diff");
});

test("every seeded state, trace and persisted-state mutation is caught by its comparator", () => {
  const root = mkdtempSync(join(tmpdir(), "parity-mutate-"));
  const a = writeRun(join(root, "a"), [[1800000001, 1]]);
  const b = writeRun(join(root, "b"), [[1800000001, 1]]);
  const results = seedMutations(a, b);
  assert.deepEqual(
    results.map((r) => [r.id, r.outcome, r.reportedBy]),
    [
      ["change-state-value", "caught", ["state-diff"]],
      ["drop-graphql-variable", "caught", ["trace-diff"]],
      ["mutation-sent-twice", "caught", ["trace-diff"]],
      ["skip-stored-row", "caught", ["persisted-diff"]],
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
  const skip = seedMutations(a, b).find((r) => r.id === "skip-stored-row")!;
  assert.equal(skip.outcome, "caught", "the favourites are still a row to drop");
  const empty = JSON.stringify({ schema: "rn2native-storage/1", kind: "mmkv", stores: { "mmkv.default": {} } });
  writeFileSync(join(b, "persisted.json"), empty);
  writeFileSync(join(a, "persisted.json"), empty);
  assert.equal(seedMutations(a, b).find((r) => r.id === "skip-stored-row")!.outcome, "not-applicable");
});
