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

export const MUTATIONS: Mutation[] = [
  {
    id: "invert-access-row",
    catches: "state-diff",
    description: "One access flag inverted from the first checkpoint on (a wrong access-table row)",
    apply: (run) => {
      const all = checkpoints(run);
      if (!all.length) return false;
      for (const cp of all) {
        const path = join(run, cp, "state.json");
        const state = readJson(path);
        if (state.schema === "rn2native-parity-state/1") state.access.manuals.romStrong = !state.access.manuals.romStrong;
        else state.stores.user.romStrongAccess = !state.stores?.user?.romStrongAccess;
        writeJson(path, state);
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
    id: "skip-progress-write",
    catches: "persisted-diff",
    description: "The newest progress row never written to storage",
    apply: (run) => {
      const path = join(run, "persisted.json");
      if (!existsSync(path)) return false;
      const dump = readJson(path);
      const key = Object.keys(dump.mmkv ?? {}).find((name) => /^user_progress_\d+$/.test(name) && dump.mmkv[name].value);
      if (!key) return false;
      const file = JSON.parse(dump.mmkv[key].value);
      const lists = ["manualProgress", "protocolProgress", "assementResults"].filter((list) => file[list]?.length);
      if (!lists.length) return false;
      const newest = (list: string) => Math.max(...file[list].map((row: Json) => row.id ?? 0));
      const list = lists.reduce((a, b) => (newest(b) > newest(a) ? b : a));
      file[list] = file[list].filter((row: Json) => row.id !== newest(list));
      dump.mmkv[key].value = JSON.stringify(file);
      writeJson(path, dump);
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
