// Mutation seeding for the state, trace and persisted-state comparators
// (docs/PARITY_EVALUATION.md §6). Visual and a11y mutations come with those gates.
//
//   node src/parity/mutate.ts <reference-run> <candidate-run>
//
// Use two runs that compare as PASS (a null test's a/ and b/). Each mutation copies the
// candidate, applies one known regression and compares it with the reference. It's caught when
// the expected comparator reports it. Prints rn2native-result/1 with the catch rate per comparator;
// exit 0 when every applicable mutation is caught, 1 otherwise, 2 if the runs don't start equal.

import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SCHEMAS, toParityPersisted, toParityState } from "./compare.ts";
import { compareRuns } from "./run.ts";

type Json = Record<string, any>;

export type Mutation = {
  id: string;
  /** The failure id the expected comparator reports. */
  catches: "state-diff" | "trace-diff" | "persisted-diff";
  description: string;
  /** Applies the regression to a copy of a run; false when the run has nothing to mutate. */
  apply: (run: string) => boolean;
};

const checkpoints = (run: string) => readdirSync(run).filter((name) => /^\d\d-/.test(name) && existsSync(join(run, name, "state.json"))).sort();
const readJson = (path: string): Json => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
const traceLines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean);
const writeLines = (path: string, lines: string[]) => writeFileSync(path, lines.length ? `${lines.join("\n")}\n` : "");

/** Rewrites the first trace line `pick` accepts, in checkpoint order. */
const editTrace = (run: string, edit: (lines: string[], index: number) => string[], pick: (op: Json) => boolean): boolean => {
  for (const cp of checkpoints(run)) {
    const path = join(run, cp, "trace.jsonl");
    if (!existsSync(path)) continue;
    const lines = traceLines(path);
    const index = lines.findIndex((line) => pick(JSON.parse(line)));
    if (index >= 0) {
      writeLines(path, edit(lines, index));
      return true;
    }
  }
  return false;
};

/** The first leaf `pick` accepts, depth first, in key order; its path, or null. JSON in a string counts as nested. */
const firstLeaf = (value: unknown, pick: (leaf: unknown) => boolean): Array<string | number> | null => {
  if (pick(value)) return [];
  const children: Array<[string | number, unknown]> = Array.isArray(value)
    ? value.map((child, i) => [i, child])
    : value && typeof value === "object"
      ? Object.keys(value).sort().filter((key) => key !== "schema").map((key) => [key, (value as Json)[key]])
      : [];
  for (const [key, child] of children) {
    const path = firstLeaf(nested(child), pick);
    if (path) return [key, ...path];
  }
  return null;
};

/** A string holding a JSON object or array, parsed; anything else as it is. */
const nested = (value: unknown): unknown => {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** `value` with the leaf at `path` replaced by `change(leaf)`, re-encoding JSON strings on the way. */
const changeAt = (value: unknown, path: Array<string | number>, change: (leaf: unknown) => unknown): unknown => {
  if (!path.length) return change(value);
  const inner = nested(value);
  const copy: any = Array.isArray(inner) ? [...inner] : { ...(inner as Json) };
  copy[path[0]] = changeAt(copy[path[0]], path.slice(1), change);
  return inner === value ? copy : JSON.stringify(copy);
};

/** A different value of the same kind: a regression a comparator must notice. */
const altered = (leaf: unknown): unknown =>
  typeof leaf === "boolean" ? !leaf : typeof leaf === "number" ? leaf + 1 : typeof leaf === "string" ? `${leaf}-mutated` : leaf === null ? "mutated" : leaf;

// Mutations work on the comparable forms (after the project's rn-state / rn-persisted hooks, with
// the schema that marks them so), so they apply to any app's state, whatever its shape.
export const MUTATIONS: Mutation[] = [
  {
    id: "change-state-value",
    catches: "state-diff",
    description: "One state value changed from the first checkpoint on (e.g. a wrong access flag)",
    apply: (run) => {
      const all = checkpoints(run);
      if (!all.length) return false;
      const first = toParityState(readJson(join(run, all[0], "state.json")));
      // The route is left alone: a wrong screen is the route gate's, not the state diff's.
      const path = firstLeaf({ ...first, route: undefined }, (leaf) => leaf === null || ["boolean", "number", "string"].includes(typeof leaf));
      if (!path) return false;
      for (const cp of all) {
        const file = join(run, cp, "state.json");
        const state = toParityState(readJson(file));
        writeJson(file, { ...(changeAt(state, path, altered) as Json), schema: SCHEMAS.state });
      }
      return true;
    },
  },
  {
    id: "drop-graphql-variable",
    catches: "trace-diff",
    description: "A request sent without one of its variables",
    apply: (run) =>
      editTrace(
        run,
        (lines, i) => {
          const op = JSON.parse(lines[i]);
          delete op.variables[Object.keys(op.variables)[0]];
          return lines.map((line, j) => (j === i ? JSON.stringify(op) : line));
        },
        (op) => op.variables && typeof op.variables === "object" && Object.keys(op.variables).length > 0,
      ),
  },
  {
    id: "mutation-sent-twice",
    catches: "trace-diff",
    description: "A mutation sent twice",
    apply: (run) => editTrace(run, (lines, i) => [...lines.slice(0, i + 1), lines[i], ...lines.slice(i + 1)], (op) => op.operationType === "mutation"),
  },
  {
    id: "skip-stored-row",
    catches: "persisted-diff",
    description: "One stored row never written (the last of the first non-empty list)",
    apply: (run) => {
      const file = join(run, "persisted.json");
      if (!existsSync(file)) return false;
      const persisted = toParityPersisted(readJson(file));
      const path = firstLeaf(persisted, (leaf) => Array.isArray(leaf) && leaf.length > 0);
      if (!path) return false;
      writeJson(file, { ...(changeAt(persisted, path, (list) => (list as unknown[]).slice(0, -1)) as Json), schema: SCHEMAS.persisted });
      return true;
    },
  },
];

export type MutationResult = { id: string; catches: Mutation["catches"]; outcome: "caught" | "missed" | "not-applicable"; reportedBy: string[] };

export const seedMutations = (reference: string, candidate: string, mutations = MUTATIONS): MutationResult[] =>
  mutations.map((mutation) => {
    const copy = mkdtempSync(join(tmpdir(), `parity-mutant-${mutation.id}-`));
    try {
      cpSync(candidate, copy, { recursive: true });
      if (!mutation.apply(copy)) return { id: mutation.id, catches: mutation.catches, outcome: "not-applicable", reportedBy: [] };
      const reportedBy = [...new Set(compareRuns(reference, copy).map((f) => f.id))].sort();
      return { id: mutation.id, catches: mutation.catches, outcome: reportedBy.includes(mutation.catches) ? "caught" : "missed", reportedBy };
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

/** Caught / applicable per comparator. */
export const catchRates = (results: MutationResult[]): Record<string, { caught: number; applicable: number }> => {
  const rates: Record<string, { caught: number; applicable: number }> = {};
  for (const result of results) {
    if (result.outcome === "not-applicable") continue;
    const rate = (rates[result.catches] ??= { caught: 0, applicable: 0 });
    rate.applicable++;
    if (result.outcome === "caught") rate.caught++;
  }
  return rates;
};

if (import.meta.main) {
  const [reference, candidate] = process.argv.slice(2);
  const print = (status: string, failures: unknown[], data: Json, exit: number): never => {
    console.log(JSON.stringify({ schema: "rn2native-result/1", command: "parity mutate", status, failures, failures_total: failures.length, artifacts: null, data }, null, 2));
    process.exit(exit);
  };
  if (!reference || !candidate) print("INVALID", [{ id: "usage", message: "node src/parity/mutate.ts <reference-run> <candidate-run>" }], {}, 64);
  const baseline = compareRuns(reference, candidate);
  if (baseline.length) print("INVALID", [{ id: "baseline-differs", message: "the runs differ before any mutation; use a passing null test" }, ...baseline], {}, 2);
  const results = seedMutations(reference, candidate);
  const missed = results.filter((r) => r.outcome === "missed");
  print(
    missed.length ? "FAIL" : "PASS",
    missed.map((r) => ({ id: "mutation-missed", message: `${r.id} should be caught by ${r.catches}; reported: ${r.reportedBy.join(", ") || "nothing"}` })),
    { results, catchRates: catchRates(results) },
    missed.length ? 1 : 0,
  );
}
