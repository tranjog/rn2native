// State and trace comparators (docs/PARITY_EVALUATION.md §3.3).
//
//   node src/parity/compare.ts <reference-dir> <candidate-dir>
//
// Each directory is one checkpoint capture: state.json (the RN probe's raw state, or the project's
// comparable state from a native probe) and trace.jsonl (the requests in that checkpoint's window).
// RN's raw state becomes comparable through the project's rn-state hook (docs/hooks.md).
// Prints one rn2native-result/1 object; exit 0 PASS, 1 FAIL, 2 INVALID (a capture can't be read).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type Endpoint, asOperation, loadEndpoints } from "./network.ts";
import { configFile } from "../home.ts";
import { runHook } from "../hooks.ts";

type Json = Record<string, any>;

export type Failure = { id: string; message: string; path?: string; expected?: unknown; actual?: unknown };

// Reviewed exceptions. Extending these needs owner approval, like the projection.
const IGNORE = JSON.parse(readFileSync(configFile("parity-ignore.json"), "utf8")) as {
  state: string[];
  traceVariables: Record<string, string[]>;
  /**
   * Variables an operation sends as a JSON string (a whole document in one field): compared parsed,
   * with `drop_keys` removed from the rows of each `unordered_lists` list and those rows sorted.
   */
  traceJsonVariables?: Record<string, Record<string, { unordered_lists?: string[]; drop_keys?: string[] }>>;
  /**
   * Numbers that depend on how fast the driver taps, compared within a margin, by state path: e.g.
   * a timer a flow starts and pauses ends a second or two apart from run to run.
   */
  tolerance?: Record<string, number>;
};

/**
 * The schema names of states and persisted storage that are already comparable: what native
 * probes emit, and what the rn-state / rn-persisted hooks return (.rn2native/config.json
 * "parity.state_schema" / "parity.persisted_schema").
 */
export const SCHEMAS = (() => {
  const path = configFile("config.json");
  const parity = existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")) as { parity?: { state_schema?: string; persisted_schema?: string } }).parity ?? {}) : {};
  return { state: parity.state_schema ?? "rn2native-parity-state/1", persisted: parity.persisted_schema ?? "rn2native-parity-persisted/1" };
})();

// --- State --------------------------------------------------------------------------------

/**
 * A state the comparator can read: one in the project's schema as it is; RN's raw probe state
 * through the rn-state hook, or as it is when the project has none (its RN probe then records the
 * comparable state itself). The route is the state's `route`.
 */
export const toParityState = (state: Json): Json =>
  state.schema === SCHEMAS.state ? state : (runHook<Json>("rn-state", { state }) ?? state);

const ignored = (path: string, patterns: string[]): boolean =>
  patterns.some((pattern) => path === pattern || path.startsWith(`${pattern}.`) || path.startsWith(`${pattern}[`));

const TOLERANCE = IGNORE.tolerance ?? {};

const diff = (expected: unknown, actual: unknown, path: string, out: Failure[], skip: string[], id = "state-diff"): void => {
  if (ignored(path, skip)) return;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      out.push({ id, message: `${path} has ${actual.length} entries, expected ${expected.length}`, path, expected, actual });
      return;
    }
    expected.forEach((value, i) => diff(value, actual[i], `${path}[${i}]`, out, skip, id));
    return;
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const key of keys) diff((expected as Json)[key], (actual as Json)[key], path ? `${path}.${key}` : key, out, skip, id);
    return;
  }
  const margin = TOLERANCE[path];
  if (margin !== undefined && typeof expected === "number" && typeof actual === "number" && Math.abs(expected - actual) <= margin) return;
  if (expected !== actual) out.push({ id, message: `${path} differs`, path, expected, actual });
};

/**
 * Compares two states; with `only`, just those top-level sections (e.g. ["route"]). `differs` are
 * paths an approved fix decision changes from RN's (a plan's `differs` lines), left out like
 * ignore.json's.
 */
export const compareState = (reference: Json, candidate: Json, only?: string[], differs: string[] = []): Failure[] => {
  const pick = ({ schema: _, ...state }: Json): unknown => (only ? Object.fromEntries(only.map((key) => [key, state[key]])) : state);
  const out: Failure[] = [];
  diff(pick(toParityState(reference)), pick(toParityState(candidate)), "", out, [...IGNORE.state, ...differs]);
  return out;
};

// --- Persisted state ----------------------------------------------------------------------

/**
 * What a journey stored, comparable: a native probe's persisted record (the project's schema) as
 * it is; RN's storage dump through the rn-persisted hook, or as it is when the project has none.
 */
export const toParityPersisted = (persisted: Json): Json =>
  persisted.schema === SCHEMAS.persisted ? persisted : (runHook<Json>("rn-persisted", { dump: persisted }) ?? persisted);

/** What each run stored, field by field; the schema field itself aside. */
export const comparePersisted = (reference: Json, candidate: Json): Failure[] => {
  const out: Failure[] = [];
  const body = ({ schema: _, ...rest }: Json) => rest;
  diff(body(toParityPersisted(reference)), body(toParityPersisted(candidate)), "", out, [], "persisted-diff");
  return out;
};

// --- Trace --------------------------------------------------------------------------------

export type TraceOp = {
  operationName: string | null;
  operationType: string | null;
  route: string | null;
  variables: unknown;
  errors: boolean;
  mocked: boolean;
};

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

const normalizeValue = (value: unknown): unknown => {
  if (typeof value === "string" && ISO_TIMESTAMP.test(value)) return "<timestamp>";
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalizeValue((value as Json)[key])]),
    );
  }
  return value;
};

/**
 * A JSON-string variable, parsed: the rows of each unordered list lose `dropKeys` (ids that are
 * creation timestamps, say) and are sorted, so the comparison sees what the document says, not how
 * it's numbered or ordered. Rows are normalized before they're sorted, so the order a platform
 * writes a row's keys in can't change where the row sorts. Unparseable text is compared as is.
 */
export const normalizeJsonDocument = (json: string, rule: { unordered_lists?: string[]; drop_keys?: string[] }): unknown => {
  try {
    const document = JSON.parse(json) as Json;
    for (const list of rule.unordered_lists ?? []) {
      if (Array.isArray(document[list])) {
        document[list] = document[list]
          .map((row: Json) => normalizeValue(row && typeof row === "object" ? Object.fromEntries(Object.entries(row).filter(([key]) => !(rule.drop_keys ?? []).includes(key))) : row))
          .sort((a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      }
    }
    return normalizeValue(document);
  } catch {
    return json;
  }
};

const dropPaths = (value: unknown, paths: string[]): unknown => {
  if (!paths.length || !value || typeof value !== "object") return value;
  const copy = structuredClone(value) as Json;
  for (const path of paths) {
    const keys = path.split(".");
    let node: Json | undefined = copy;
    for (const key of keys.slice(0, -1)) node = node?.[key];
    if (node) delete node[keys.at(-1)!];
  }
  return copy;
};

/**
 * GraphQL's input coercion: a list argument given one plain value receives a one-item list, so
 * `endDate: "<=…"` (RN, a string) and `endDate: ["<=…"]` (Apollo iOS and Kotlin, typed lists) send
 * the server the same thing. Top-level variables only.
 */
const coerceSingletonLists = (variables: Json | null): Json | null =>
  variables && typeof variables === "object" && !Array.isArray(variables)
    ? Object.fromEntries(
        Object.entries(variables).map(([key, value]) => [key, Array.isArray(value) && value.length === 1 && (value[0] === null || typeof value[0] !== "object") ? value[0] : value]),
      )
    : variables;

export type TraceRules = Pick<typeof IGNORE, "traceVariables" | "traceJsonVariables">;

export const normalizeTrace = (jsonl: string, endpoints: Endpoint[] = loadEndpoints(), rules: TraceRules = IGNORE): TraceOp[] =>
  jsonl
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => asOperation(JSON.parse(line) as Json, endpoints))
    .map((line) => {
      let variables = coerceSingletonLists(normalizeValue(line.variables ?? null) as Json | null);
      for (const [name, rule] of Object.entries(rules.traceJsonVariables?.[line.operationName] ?? {})) {
        if (typeof line.variables?.[name] === "string") variables = { ...variables, [name]: normalizeJsonDocument(line.variables[name], rule) };
      }
      return {
        operationName: line.operationName ?? null,
        operationType: line.operationType ?? null,
        route: line.route ?? null,
        variables: dropPaths(variables, rules.traceVariables[line.operationName] ?? []),
        errors: Array.isArray(line.errors) ? line.errors.length > 0 : Boolean(line.errors),
        mocked: line.mocked === true,
      };
    });

const label = (op: TraceOp) => `${op.operationName ?? "<anonymous>"} on ${op.route ?? "<no route>"}`;

/**
 * Queries a screen sends together race: the trace records responses, which arrive in either
 * order (CheckAuthAndAccess and Flow after sign-in). Within a run of consecutive queries from
 * one route, sort them. A mutation answered during such a run is a follow-up to one of its
 * queries (CheckAuthAndAccess → AccessLevel on Today), whose response may land before or after
 * the run's other queries: it goes after the run's queries, mutations in their own order. A
 * mutation answered before any query of a run, and a route change, still fix the order.
 */
export const canonicalOrder = (ops: TraceOp[]): TraceOp[] => {
  const out: TraceOp[] = [];
  let queries: TraceOp[] = [];
  let followUps: TraceOp[] = [];
  const key = (op: TraceOp) => `${op.operationName ?? ""}\u0000${JSON.stringify(op.variables)}`;
  const flush = () => {
    out.push(...queries.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)), ...followUps);
    queries = [];
    followUps = [];
  };
  for (const op of ops) {
    if (op.operationType !== "query") {
      if (op.operationType === "mutation" && queries.length) {
        followUps.push(op);
        continue;
      }
      flush();
      out.push(op);
      continue;
    }
    if (queries.length && queries[0].route !== op.route) flush();
    queries.push(op);
  }
  flush();
  return out;
};

const sameOp = (a: TraceOp, b: TraceOp) =>
  a.operationName === b.operationName &&
  a.operationType === b.operationType &&
  a.route === b.route &&
  a.errors === b.errors &&
  a.mocked === b.mocked &&
  JSON.stringify(a.variables) === JSON.stringify(b.variables);

/**
 * `subset`: every request the candidate sent matches one the reference sent, in order (route,
 * variables and all), but the reference may have sent more. For a feature's checkpoints before its
 * last: RN's screen also sends what later checkpoints port (Today's second Flow query once access
 * sync marks a test user), which the last checkpoint's exact comparison then requires.
 * A request the flow mocks (`# hold:`, `# empty:`, `# fail:`; `mocked` in the trace) is the
 * checkpoint's own, though: the candidate must send it too (`trace-missing`). auth.login's iOS
 * sign-in request passed without sending Authenticate (2026-11-22).
 */
const compareTraceSubset = (reference: TraceOp[], candidate: TraceOp[]): Failure[] => {
  const out: Failure[] = [];
  let next = 0;
  candidate.forEach((actual, i) => {
    const found = reference.findIndex((expected, j) => j >= next && sameOp(expected, actual));
    if (found >= 0) {
      next = found + 1;
      return;
    }
    const sameName = reference.filter((expected) => expected.operationName === actual.operationName);
    out.push({
      id: "trace-diff",
      message: `[${i}] ${label(actual)}: RN sent no such request${sameName.length ? " at this point (different route, variables or order)" : ""}`,
      path: `[${i}]`,
      expected: sameName.length ? sameName.map((op) => ({ route: op.route, variables: op.variables })) : null,
      actual: { route: actual.route, variables: actual.variables },
    });
  });
  const count = (ops: TraceOp[], name: string | null) => ops.filter((op) => op.operationName === name).length;
  for (const name of [...new Set(reference.filter((op) => op.mocked).map((op) => op.operationName))]) {
    const expected = count(reference.filter((op) => op.mocked), name);
    const actual = count(candidate, name);
    if (actual < expected)
      out.push({
        id: "trace-missing",
        message: `${name ?? "<anonymous>"} sent ${actual} times, expected ${expected}: the flow mocks it, so it's this checkpoint's request`,
        path: name ?? "",
        expected,
        actual,
      });
  }
  return out;
};

/**
 * `exact` (default): same operations, in the same order, from the same routes, with the same
 * variables. `subset`: see compareTraceSubset.
 */
/** `ops` with only the first of each operation named in `once` (an approved `fix` decision's `dedupes`). */
export const firstOnly = (ops: TraceOp[], once: string[]): TraceOp[] => {
  const seen = new Set<string>();
  return ops.filter((op) => {
    const name = op.operationName ?? "";
    if (!once.includes(name)) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
};

/**
 * `ops` with each variable named in `emptyAbsent` (`Op.variable`, an approved `fix` decision's
 * `empty-is-absent`) dropped where it holds "": native sends it empty where RN leaves it out.
 */
export const dropEmpty = (ops: TraceOp[], emptyAbsent: string[]): TraceOp[] =>
  ops.map((op) => {
    const names = emptyAbsent.filter((v) => v.startsWith(`${op.operationName}.`)).map((v) => v.slice(`${op.operationName}.`.length));
    const vars = op.variables;
    if (!names.length || !vars || typeof vars !== "object" || Array.isArray(vars)) return op;
    return { ...op, variables: Object.fromEntries(Object.entries(vars).filter(([key, value]) => !(names.includes(key) && value === ""))) };
  });

export const compareTrace = (referenceOps: TraceOp[], candidateOps: TraceOp[], mode: "exact" | "subset" = "exact", once: string[] = [], emptyAbsent: string[] = []): Failure[] => {
  const out: Failure[] = [];
  // An operation a `fix` decision says is sent once (RN sends it again): repeats count on neither side.
  const reference = firstOnly(canonicalOrder(dropEmpty(referenceOps, emptyAbsent)), once);
  const candidate = firstOnly(canonicalOrder(dropEmpty(candidateOps, emptyAbsent)), once);
  if (mode === "subset") return compareTraceSubset(reference, candidate);
  const count = (ops: TraceOp[]) =>
    ops.reduce((map, op) => map.set(op.operationName ?? "", (map.get(op.operationName ?? "") ?? 0) + 1), new Map<string, number>());
  const expectedCounts = count(reference);
  const actualCounts = count(candidate);
  for (const name of [...new Set([...expectedCounts.keys(), ...actualCounts.keys()])].sort()) {
    const expected = expectedCounts.get(name) ?? 0;
    const actual = actualCounts.get(name) ?? 0;
    if (expected !== actual) {
      out.push({ id: "trace-diff", message: `${name || "<anonymous>"} sent ${actual} times, expected ${expected}`, path: name, expected, actual });
    }
  }
  if (out.length) return out; // Order and payloads only mean something once the counts match.
  reference.forEach((expected, i) => {
    const actual = candidate[i];
    const at = `[${i}] ${label(expected)}`;
    if (expected.operationName !== actual.operationName) {
      out.push({ id: "trace-diff", message: `${at}: order differs, got ${label(actual)}`, path: `[${i}]`, expected: expected.operationName, actual: actual.operationName });
      return;
    }
    for (const field of ["operationType", "route", "errors", "mocked"] as const) {
      if (expected[field] !== actual[field]) {
        out.push({ id: "trace-diff", message: `${at}: ${field} differs`, path: `[${i}].${field}`, expected: expected[field], actual: actual[field] });
      }
    }
    if (JSON.stringify(expected.variables) !== JSON.stringify(actual.variables)) {
      out.push({ id: "trace-diff", message: `${at}: variables differ`, path: `[${i}].variables`, expected: expected.variables, actual: actual.variables });
    }
  });
  return out;
};

// --- CLI ----------------------------------------------------------------------------------

if (import.meta.main) {
  const [referenceDir, candidateDir] = process.argv.slice(2);
  const result = (status: string, exit: number, failures: Failure[], data: Json = {}) => {
    console.log(JSON.stringify({
      schema: "rn2native-result/1",
      command: "parity compare",
      status,
      failures: failures.slice(0, 20),
      failures_total: failures.length,
      artifacts: null,
      data,
    }, null, 2));
    process.exit(exit);
  };
  if (!referenceDir || !candidateDir) {
    result("INVALID", 64, [{ id: "usage", message: "node src/parity/compare.ts <reference-dir> <candidate-dir>" }]);
  }
  const missing = [referenceDir, candidateDir]
    .flatMap((dir) => ["state.json", "trace.jsonl"].map((file) => join(dir, file)))
    .filter((path) => !existsSync(path));
  if (missing.length) {
    result("INVALID", 2, missing.map((path) => ({ id: "probe-empty", message: `${path} is missing` })));
  }
  const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
  const failures = [
    ...compareState(JSON.parse(read(referenceDir, "state.json")), JSON.parse(read(candidateDir, "state.json"))),
    ...compareTrace(normalizeTrace(read(referenceDir, "trace.jsonl")), normalizeTrace(read(candidateDir, "trace.jsonl"))),
  ];
  result(failures.length ? "FAIL" : "PASS", failures.length ? 1 : 0, failures);
}
