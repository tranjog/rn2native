// Runs a shared Maestro flow checkpoint by checkpoint and captures the parity probe at each one
// (docs/parity-evaluation.md §3.1–3.2). rn2native will dispatch to this (tooling-contract.md §2).
//
// <flow> is an id in shared/e2e/flows/ or a path to a flow file.
//
//   rn2native parity run <flow> --device <ios|android>:<id> --out <dir> [--access <level|json>] [--backup empty] [--clock <iso>] [--sign-in]
//   rn2native parity null-test <flow> --device <ios|android>:<id> --out <dir> [mocks as for run]
//   rn2native parity compare <reference-run-dir> <candidate-run-dir>
//
// `run` writes <out>/<NN>-<Screen>/{state.json, trace.jsonl, trace-full.jsonl, screen.png or screen-error.txt, mask.json}, run.json and
// persisted.json (storage after the journey: a native probe's own persisted.json, or RN's storage
// dumped and sanitized).
// trace.jsonl is the checkpoint's window: the network requests (GraphQL or HTTP) since the previous checkpoint.
// Every run starts from a seeded fixture: the flow's own, or baselineFixture() for flows that
// declare none. Those flows otherwise start wherever the previous flow left the device, which no
// other run (RN or native) can reproduce. The flow files and the manifest are unchanged.
//
// The app's clock starts at DEFAULT_CLOCK (or --clock) on every launch, so dates the app derives
// from "today" (dates shown, query date ranges, anything counted by day) are the same in every run.
// --access / --backup seed response mocks with the flow's fixture (manifest states with `access`,
// or no server backup; see docs/parity-probe.md, which the app reads). A flow's `# hold: Op, …` header
// seeds a hold mock with them: the app never gets an answer to those operations, so a short-lived
// state (a manifest state with `hold`) stays on screen for its screenshot (#42). A `# empty: Op, …`
// header seeds an empty mock: those operations' top-level lists reach the app empty, so an empty
// state (a manifest state with `empty`) shows whatever the server holds for the clock's date. A
// `# fail: Op, …` header seeds a fail mock: those operations are never sent and are answered with a
// GraphQL error, so an error state (a manifest state with `fail`) shows with a valid session. A
// `# backup: empty` header adds the --backup empty mock (a state whose server holds no backup).
// `null-test` runs the flow twice and compares every checkpoint (the RN-vs-RN null test).
// --sign-in signs the test account in afresh (`rn2native app sign-in`, with `--backup empty` when the
// run has that mock) before each run, before the fixture is seeded: the session and cached user are then exactly what RN's login leaves, whatever
// earlier runs left (RN keeps e.g. isTestUser in its cached user once Today has synced it). Checkpoint
// flows use it for both the RN capture and the native run, so the two start alike.
// Every command prints one rn2native-result/1 object; exit 0 PASS, 1 FAIL, 2 INVALID, 3 INFRA, 64 usage.
//
// The runner seeds the fixture, the clock and the mocks itself (seed.ts), runs each segment with
// rn2native's own Maestro runner (cli/flow.ts: the test account's env, redaction, INFRA vs FAIL),
// and reads the probe's records through probe.ts (docs/parity-probe.md). Nothing in the RN checkout
// runs. The app on the device must be an E2E build. The native app keeps the same bundle id, so the
// same runner captures it.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { type Failure, comparePersisted, compareState, compareTrace, normalizeTrace } from "./compare.ts";
import { adb } from "../cli/device.ts";
import { json } from "../generators/lib.ts";
import { type Control, parseMocks, sanitizeDump, seedDevice } from "./seed.ts";
import { runMaestro } from "../cli/flow.ts";
import { dumpStorage } from "../storage/index.ts";
import { PROBE_KEYS, probeSettings, probeTrace, readProbe } from "./probe.ts";
import { captureScreen } from "./screen.ts";
import { androidSandbox, iosSandbox } from "../storage/sandbox.ts";
import { flowBackup, flowEmpties, flowFails, flowHolds, segmentFlow } from "./segment.ts";

import { ROOT, tool } from "../home.ts";

const FLOWS = join(ROOT, "shared/e2e/flows");
// Lets the app finish its debounced store write (300 ms in the RN probe) before pulling.
const SETTLE_MS = 1000;
/**
 * The fixture seeded before flows without a `# fixture:` header: config parity.fixtures.baseline,
 * by default `signed-in` (shared/e2e/fixtures/<name>.json).
 */
export const baselineFixture = (): string => {
  const path = join(ROOT, ".rn2native/config.json");
  const name = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { parity?: { fixtures?: { baseline?: string } } }).parity?.fixtures?.baseline : undefined;
  return name ?? "signed-in";
};

/**
 * Where a flow's `# fixture: <name>` comes from: shared/e2e/fixtures/<name>.json in the checkout
 * holding the flow (a feature worktree may add one), else in this one.
 */
export const fixtureSource = (name: string, flowPath: string, root: string): { kind: "own"; path: string } | { kind: "missing" } => {
  for (let dir = dirname(resolve(flowPath)); dir !== dirname(dir); dir = dirname(dir)) {
    const candidate = join(dir, "shared/e2e/fixtures", `${name}.json`);
    if (existsSync(candidate)) return { kind: "own", path: candidate };
  }
  const own = join(root, "shared/e2e/fixtures", `${name}.json`);
  return existsSync(own) ? { kind: "own", path: own } : { kind: "missing" };
};

// The fixtures' progress is dated up to the day before this.
export const DEFAULT_CLOCK = "2026-11-07T08:00:00Z";
// A long segment (every step of a long journey) can take a quarter of an hour. Maestro can hang on
// a step without timing out (Android eraseText), so a segment past this is INFRA: a hung segment is
// a device's trouble, and the caller restarts the device and retries it.
const SEGMENT_MINUTES = 20;

type Status = "PASS" | "FAIL" | "INVALID" | "INFRA" | "BLOCKED";
const EXIT: Record<Status, number> = { PASS: 0, FAIL: 1, INVALID: 2, INFRA: 3, BLOCKED: 4 };

const finish = (command: string, status: Status, failures: Failure[], artifacts: string | null, data: object = {}, exit?: number): never => {
  console.log(
    JSON.stringify(
      { schema: "rn2native-result/1", command: `parity ${command}`, status, failures: failures.slice(0, 20), failures_total: failures.length, artifacts, data },
      null,
      2,
    ),
  );
  process.exit(exit ?? EXIT[status]);
};

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The lines of `full` that weren't in `previous`, allowing for the probe dropping old lines. */
export const traceWindow = (previous: string[], full: string[]): string[] => {
  for (let overlap = Math.min(previous.length, full.length); overlap > 0; overlap--) {
    const tail = previous.slice(previous.length - overlap);
    if (tail.every((line, i) => line === full[i])) return full.slice(overlap);
  }
  return full;
};

type Device = { platform: "ios" | "android"; id: string };
const parseDevice = (value: string | undefined): Device | null => {
  const match = value?.match(/^(ios|android):(.+)$/);
  return match ? { platform: match[1] as Device["platform"], id: match[2] } : null;
};

type Checkpoint = { index: number; checkpoint: string; dir: string; traceLines: number };

/** A flow id in shared/e2e/flows, or a path to a flow file (checkpoint flows in shared/e2e/checkpoints/). */
export const flowFile = (flow: string): string => (/\.ya?ml$/.test(flow) ? resolve(process.env.RN2NATIVE_CALLER_CWD ?? process.cwd(), flow) : join(FLOWS, `${flow}.yaml`));
const flowName = (flow: string) => basename(flow).replace(/\.ya?ml$/, "");

/**
 * What the app's probe holds now (probe.ts): the native app's records when it has a state, else
 * RN's. The two apps share a bundle id, so the one installed is the one that has records.
 */
const pullProbe = (device: Device): Record<string, string> | null => {
  const sandbox = device.platform === "ios" ? iosSandbox(device.id) : androidSandbox(device.id);
  const settings = probeSettings();
  for (const place of [settings.native, settings.rn]) {
    const records = readProbe(sandbox, place);
    if (records[PROBE_KEYS.state]) return records;
  }
  return null;
};

/** The run's mocks plus the flow's own: `# backup: empty` adds `--backup empty` unless the run sets a backup. */
export const withFlowMocks = (mocks: string[], flowText: string): string[] =>
  flowBackup(flowText) === "empty" && !mocks.includes("--backup") ? [...mocks, "--backup", "empty"] : mocks;

/**
 * `rn2native app sign-in`'s arguments: the run's `--backup empty` mock makes it a fresh device's login with
 * no backup, and the run's fixture (`--progress`) is the progress the login finds on the device.
 */
export const signInArgs = (deviceId: string, mocks: string[], fixture?: string): string[] => {
  const backup = mocks.indexOf("--backup");
  return [
    "app",
    "sign-in",
    "--device",
    deviceId,
    ...(backup >= 0 && mocks[backup + 1] === "empty" ? ["--backup", "empty"] : []),
    ...(fixture ? ["--progress", fixture] : []),
  ];
};

/** The file of the fixture a run seeds first (the flow's `# fixture:`, else the baseline fixture), or undefined. */
export const runFixture = (flowText: string, flowPath: string): string | undefined => {
  const name = flowText.match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1] ?? baselineFixture();
  const source = fixtureSource(name, flowPath, ROOT);
  return source.kind === "own" ? source.path : undefined;
};

/** The seed's control keys (probe.ts) from the run's mock arguments and the flow's own headers. */
export const runControl = (mocks: string[], hold: string[], empty: string[], fail: string[]): Control => {
  const value = (name: string) => {
    const at = mocks.indexOf(name);
    return at >= 0 ? mocks[at + 1] : undefined;
  };
  return { clock: value("--clock"), mocks: parseMocks({ access: value("--access"), backup: value("--backup"), hold, empty, fail }) };
};

/** `rn2native app sign-in` on the device; null when it passed, else why not. */
const signIn = (device: Device, mocks: string[], fixture?: string): { status: Status; failures: Failure[] } | null => {
  const step = spawnSync(tool("rn2native"), signInArgs(device.id, mocks, fixture), { encoding: "utf8" });
  try {
    const parsed = JSON.parse(step.stdout) as { status: Status; failures: Failure[] };
    return parsed.status === "PASS" ? null : { status: parsed.status, failures: parsed.failures.map((f) => ({ ...f, message: `sign-in: ${f.message}` })) };
  } catch {
    return { status: "INFRA", failures: [{ id: "sign-in-failed", message: `rn2native app sign-in printed no result: ${(step.stderr ?? "").trim().split("\n").pop() ?? ""}` }] };
  }
};

/** Puts an Android device back upright, with auto-rotate on (the emulator's boot settings). */
const resetOrientation = (serial: string): void => {
  adb(serial, ["shell", "settings", "put", "system", "accelerometer_rotation", "1"]);
  adb(serial, ["shell", "settings", "put", "system", "user_rotation", "0"]);
};

const runFlow = (
  flowArg: string,
  device: Device,
  out: string,
  given: string[] = [],
  signInFirst = false,
): { status: Status; failures: Failure[]; checkpoints: Checkpoint[] } => {
  const flowPath = flowFile(flowArg);
  const flow = flowName(flowArg);
  const flowText = readFileSync(flowPath, "utf8");
  // A flow that turns an Android device (Maestro's setOrientation) leaves it turned, with
  // auto-rotate off, and a Maestro turn back doesn't hold into the next session: every run starts
  // upright, with auto-rotate on as the emulator boots, so it doesn't open screens sideways.
  if (device.platform === "android") resetOrientation(device.id);
  // The flow's own `# backup: empty` joins the run's mocks before the sign-in, which reads them.
  const mocks = withFlowMocks(given, flowText);
  if (signInFirst) {
    // The login finds the progress the run's fixture then seeds (RN's login reads the stored
    // progress's guide flags), not what earlier runs left on the device.
    const failed = signIn(device, mocks, runFixture(flowText, flowPath));
    if (failed) return { ...failed, checkpoints: [] };
  }
  const segments = segmentFlow(flowText, flowPath);
  // The flow's `# hold:` operations are seeded with its other mocks; every run of the flow holds them.
  const holds = flowHolds(flowText);
  const empties = flowEmpties(flowText);
  const fails = flowFails(flowText);
  if (segments[0] && !segments[0].yaml.startsWith("# fixture:")) {
    segments[0] = { ...segments[0], yaml: `# fixture: ${baselineFixture()}\n${segments[0].yaml}` };
  }
  const work = mkdtempSync(join(tmpdir(), `parity-${flow}-`));
  mkdirSync(out, { recursive: true });
  const checkpoints: Checkpoint[] = [];
  // Seeding a fixture resets the probe's records. Without one, the device keeps the records of
  // earlier runs, so the first window starts from what's there now.
  const pullTrace = (): string[] | null => {
    const records = pullProbe(device);
    return records ? probeTrace(records) : null;
  };
  // Seeding resets the probe's records; this only matters if a seed is ever skipped.
  let previous: string[] = segments[0]?.yaml.startsWith("# fixture:") ? [] : (pullTrace() ?? []);
  try {
    for (const segment of segments) {
      const name = `${String(segment.index + 1).padStart(2, "0")}-${segment.checkpoint}`;
      const segmentPath = join(work, `${flow}-${name}.yaml`);
      // The first segment seeds the run's fixture, with the clock and mocks; Maestro then runs
      // each segment without the header.
      const named = segment.index === 0 ? segment.yaml.match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1] : undefined;
      writeFileSync(segmentPath, segment.yaml.replace(/^#\s*fixture:.*\n/m, ""));
      if (named) {
        const source = fixtureSource(named, flowPath, ROOT);
        if (source.kind === "missing") return { status: "INVALID", failures: [{ id: "fixture-missing", message: `${flow}: no fixture shared/e2e/fixtures/${named}.json` }], checkpoints };
        try {
          const seeded = seedDevice(device.platform === "ios" ? iosSandbox(device.id) : androidSandbox(device.id), JSON.parse(readFileSync(source.path, "utf8")), {
            merge: true,
            control: runControl(mocks, holds, empties, fails),
          });
          writeFileSync(join(out, `${name}-seed.json`), `${JSON.stringify({ fixture: named, ...seeded }, null, 2)}\n`);
        } catch (error) {
          return { status: "INFRA", failures: [{ id: "seed-failed", message: `${flow}: seeding ${named} failed: ${(error as Error).message}` }], checkpoints };
        }
      }
      const maestroDir = join(out, `${name}-maestro`);
      const segmentRun = runMaestro(`${device.id}`, segmentPath, relative(ROOT, maestroDir), {}, SEGMENT_MINUTES);
      if (segmentRun.status !== "PASS") {
        // Driver and device failures say nothing about the app: INFRA, so they're retried, not judged.
        return {
          status: segmentRun.status === "INFRA" ? "INFRA" : "FAIL",
          failures: segmentRun.failures.map((failure) => ({ ...failure, message: `${flow} segment ${name}: ${failure.message}` })),
          checkpoints,
        };
      }

      sleep(SETTLE_MS);
      const records = pullProbe(device);
      if (!records) {
        return {
          status: "INFRA",
          failures: [{ id: "probe-empty", message: `${name}: the app has no probe records. Is it an E2E build, launched since seeding? (docs/parity-probe.md)` }],
          checkpoints,
        };
      }

      const dir = join(out, name);
      mkdirSync(dir, { recursive: true });
      const full = probeTrace(records);
      const window = traceWindow(previous, full);
      previous = full;
      writeFileSync(join(dir, "state.json"), json(JSON.parse(records[PROBE_KEYS.state])));
      writeFileSync(join(dir, "trace-full.jsonl"), full.length ? `${full.join("\n")}\n` : "");
      writeFileSync(join(dir, "trace.jsonl"), window.length ? `${window.join("\n")}\n` : "");
      // The screen at this point, for the visual gate (screen.ts).
      captureScreen(device.id, dir);
      checkpoints.push({ index: segment.index, checkpoint: segment.checkpoint, dir: name, traceLines: window.length });
    }
    // What the journey left in storage, for the persisted-state comparator. A native probe writes
    // persisted.json (rn2native-parity-persisted/1) next to its other records: native apps keep progress
    // in their own database, not in the RN storage. RN's probe has no such key, so RN storage is
    // dumped, its session secrets put back to placeholders (sanitizeDump).
    const persisted = pullProbe(device)?.[PROBE_KEYS.persisted];
    if (persisted) {
      writeFileSync(join(out, "persisted.json"), `${JSON.stringify(JSON.parse(persisted), null, 2)}\n`);
    } else {
      try {
        const dump = sanitizeDump(dumpStorage(device.platform === "ios" ? iosSandbox(device.id) : androidSandbox(device.id)));
        writeFileSync(join(out, "persisted.json"), `${JSON.stringify(dump, null, 2)}\n`);
      } catch (error) {
        return { status: "INFRA", failures: [{ id: "storage-dump-failed", message: (error as Error).message }], checkpoints };
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  writeFileSync(join(out, "run.json"), `${JSON.stringify({ flow, device: `${device.platform}:${device.id}`, mocks, hold: holds, empty: empties, fail: fails, signed_in: signInFirst, checkpoints }, null, 2)}\n`);
  return { status: "PASS", failures: [], checkpoints };
};

/**
 * What a comparison covers. `full`: state, trace and persisted storage. `route-trace`: only where
 * each checkpoint is and what it sent, for a feature's checkpoints before its last: RN's screen does
 * everything on mount, so state the later checkpoints port can't match yet. Its trace comparison is
 * `subset`: what native sent must match what RN sent, but RN may have sent more.
 */
export type CompareScope = "full" | "route-trace";

/** Compares two run directories checkpoint by checkpoint. */
/** The screen a capture's state is on (RN's route, e.g. "onboarding"), or null. */
const routeOf = (state: { route?: { current?: unknown } }): string | null => (typeof state.route?.current === "string" ? state.route.current : null);

/**
 * Compares a candidate run with its reference, checkpoint by checkpoint. `unported` names screens
 * (manifest `screens`, e.g. "Onboarding") another feature owns and hasn't ported on the platform: a
 * capture RN made on one holds what that screen did on mount, which native can't do yet, so it is
 * compared as `route-trace` even in a `full` run, and persisted storage (saved at the run's end) is
 * skipped when the run ends on one.
 */
export const compareRuns = (referenceDir: string, candidateDir: string, scope: CompareScope = "full", once: string[] = [], emptyAbsent: string[] = [], unported: string[] = [], differs: string[] = []): Failure[] => {
  const read = (dir: string) =>
    existsSync(join(dir, "run.json"))
      ? (JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).checkpoints as Checkpoint[])
      : readdirSync(dir)
          .filter((name) => /^\d\d-/.test(name) && existsSync(join(dir, name, "state.json")))
          .sort()
          .map((name, index) => ({ index, checkpoint: name.slice(3), dir: name, traceLines: 0 }));
  const reference = read(referenceDir);
  const candidate = read(candidateDir);
  const failures: Failure[] = [];
  const shape = (cps: Checkpoint[]) => cps.map((cp) => cp.checkpoint).join(" > ");
  if (shape(reference) !== shape(candidate)) {
    return [{ id: "checkpoint-mismatch", message: "the runs reached different checkpoints", expected: shape(reference), actual: shape(candidate) }];
  }
  const away = new Set(unported.map((screen) => screen.toLowerCase()));
  let endsAway = false;
  for (const [i, cp] of reference.entries()) {
    const a = join(referenceDir, cp.dir);
    const b = join(candidateDir, candidate[i].dir);
    const prefix = (f: Failure): Failure => ({ ...f, message: `${cp.dir}: ${f.message}`, path: `${cp.dir}/${f.path ?? ""}` });
    const refState = JSON.parse(readFileSync(join(a, "state.json"), "utf8"));
    const onUnported = away.has(routeOf(refState)?.toLowerCase() ?? "");
    endsAway = onUnported;
    const full = scope === "full" && !onUnported;
    failures.push(
      ...compareState(refState, JSON.parse(readFileSync(join(b, "state.json"), "utf8")), full ? undefined : ["route"], differs).map(prefix),
      ...compareTrace(
        normalizeTrace(readFileSync(join(a, "trace.jsonl"), "utf8")),
        normalizeTrace(readFileSync(join(b, "trace.jsonl"), "utf8")),
        full ? "exact" : "subset",
        once,
        emptyAbsent,
      ).map(prefix),
    );
  }
  if (scope !== "full" || endsAway) return failures;
  // Captures made before the runner saved storage have no persisted.json; compare it when both do.
  const persisted = (dir: string) => join(dir, "persisted.json");
  const hasReference = existsSync(persisted(referenceDir));
  if (hasReference !== existsSync(persisted(candidateDir))) {
    failures.push({ id: "persisted-missing", message: `persisted.json is missing from the ${hasReference ? "candidate" : "reference"} run` });
  } else if (hasReference) {
    const read = (dir: string) => JSON.parse(readFileSync(persisted(dir), "utf8"));
    failures.push(...comparePersisted(read(referenceDir), read(candidateDir)).map((f) => ({ ...f, message: `persisted: ${f.message}`, path: `persisted/${f.path ?? ""}` })));
  }
  return failures;
};

// --- CLI ----------------------------------------------------------------------------------

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const usage =
    "rn2native parity run|null-test <flow> --device <ios|android>:<id> --out <dir> [--access <level|json>] [--backup empty] [--clock <iso>] [--sign-in] | compare <reference-run> <candidate-run>";

  if (command === "compare") {
    const [a, b] = rest;
    if (!a || !b) finish(command, "INVALID", [{ id: "usage", message: usage }], null, {}, 64);
    const failures = compareRuns(a, b);
    finish(command, failures.length ? "FAIL" : "PASS", failures, null);
  }

  if (command !== "run" && command !== "null-test") finish(command ?? "", "INVALID", [{ id: "usage", message: usage }], null, {}, 64);
  const flow = rest[0];
  const device = parseDevice(flag("device"));
  const out = flag("out");
  if (!flow || flow.startsWith("--") || !device || !out) finish(command, "INVALID", [{ id: "usage", message: usage }], null, {}, 64);
  if (!existsSync(flowFile(flow))) finish(command, "BLOCKED", [{ id: "unknown-flow", message: `no flow ${flow} (an id in shared/e2e/flows/ or a .yaml path)` }], null);

  const mocks = [
    "--clock",
    flag("clock") ?? DEFAULT_CLOCK,
    ...(["access", "backup"] as const).flatMap((name) => (flag(name) === undefined ? [] : [`--${name}`, flag(name)!])),
  ];
  const outDir = resolve(out!);
  const signInFirst = rest.includes("--sign-in");
  if (command === "run") {
    const result = runFlow(flow, device!, outDir, mocks, signInFirst);
    finish(command, result.status, result.failures, outDir, { checkpoints: result.checkpoints });
  }

  const first = runFlow(flow, device!, join(outDir, "a"), mocks, signInFirst);
  if (first.status !== "PASS") finish(command, first.status, first.failures, outDir, { run: "a" });
  const second = runFlow(flow, device!, join(outDir, "b"), mocks, signInFirst);
  if (second.status !== "PASS") finish(command, second.status, second.failures, outDir, { run: "b" });
  const failures = compareRuns(join(outDir, "a"), join(outDir, "b"));
  finish(command, failures.length ? "FAIL" : "PASS", failures, outDir, { checkpoints: first.checkpoints.map((cp) => cp.dir) });
}
