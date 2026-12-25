// Runs a shared Maestro flow checkpoint by checkpoint and captures the parity probe at each one
// (docs/PARITY_EVALUATION.md §3.1–3.2). rn2native will dispatch to this (TOOLING_CONTRACT §2).
//
// <flow> is an id in shared/e2e/flows/ or a path to a flow file.
//
//   rn2native parity run <flow> --device <ios|android>:<id> --out <dir> [--access <level|json>] [--backup empty] [--clock <iso>] [--sign-in]
//   rn2native parity null-test <flow> --device <ios|android>:<id> --out <dir> [mocks as for run]
//   rn2native parity compare <reference-run-dir> <candidate-run-dir>
//
// `run` writes <out>/<NN>-<Screen>/{state.json, trace.jsonl, trace-full.jsonl, screen.png or screen-error.txt, mask.json}, run.json and
// persisted.json (storage after the journey: a native probe's own persisted.json, or for RN
// bin/dump-legacy-fixture).
// trace.jsonl is the checkpoint's window: the network requests (GraphQL or HTTP) since the previous checkpoint.
// Every run starts from a seeded fixture: the flow's own, or BASELINE_FIXTURE for flows that
// declare none. Those flows otherwise start wherever the previous flow left the device, which no
// other run (RN or native) can reproduce. The flow files and the manifest are unchanged.
//
// The app's clock starts at DEFAULT_CLOCK (or --clock) on every launch, so dates the app derives
// from "today" (streaks, the Today flow, query date ranges) are the same in every run.
// --access / --backup seed response mocks with the flow's fixture (manifest states with `access`,
// or no server backup; see reference/rn/bin/seed-legacy-fixture). A flow's `# hold: Op, …` header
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
// Devices are driven through the RN repo's own scripts (reference/rn/bin/e2e, which seeds the
// flow's fixture and loads the test account, and bin/parity-pull), never directly. The app on
// the device must be an E2E build (E2E=1). The native apps keep the same bundle ids and probe
// storage, so the same runner captures them.

import { traceFile } from "./network.ts";
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { type Failure, comparePersisted, compareState, compareTrace, normalizeTrace } from "./compare.ts";
import { scrubDir } from "../cli/account.ts";
import { classifyFailure, driverDiedIn, failedSteps, showsForeignSystemDialog, withScratchTmp } from "../cli/maestro.ts";
import { adb } from "../cli/device.ts";
import { captureScreen } from "./screen.ts";
import { flowBackup, flowEmpties, flowFails, flowHolds, segmentFlow } from "./segment.ts";

import { ROOT, tool } from "../home.ts";

const RN = join(ROOT, "reference/rn");
const FLOWS = join(ROOT, "shared/e2e/flows");
// Lets the app finish its debounced store write (300 ms in the RN probe) before pulling.
const SETTLE_MS = 1000;
// shared/e2e/fixtures/<name>.json, seeded before flows without a `# fixture:` header.
export const BASELINE_FIXTURE = "subscriber";

/** Runs one of reference/rn's bin scripts with a temp directory of its own (withScratchTmp). */
const rnScript = (script: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) =>
  withScratchTmp(process.env, (env) => spawnSync(join(RN, script), args, { ...options, env }));
/**
 * Where a flow's `# fixture: <name>` comes from. RN's bin/e2e seeds only its own
 * (reference/rn/.maestro/fixtures); a fixture added since (shared/e2e/fixtures/, port-tests) is
 * found in the checkout holding the flow (a feature worktree), else in this one, and seeded here.
 */
export const fixtureSource = (name: string, flowPath: string, rn: string, root: string): { kind: "rn" } | { kind: "own"; path: string } | { kind: "missing" } => {
  if (existsSync(join(rn, ".maestro/fixtures", `${name}.json`))) return { kind: "rn" };
  for (let dir = dirname(resolve(flowPath)); dir !== dirname(dir); dir = dirname(dir)) {
    const candidate = join(dir, "shared/e2e/fixtures", `${name}.json`);
    if (existsSync(candidate)) return { kind: "own", path: candidate };
  }
  const own = join(root, "shared/e2e/fixtures", `${name}.json`);
  return existsSync(own) ? { kind: "own", path: own } : { kind: "missing" };
};

// The fixtures' progress is dated up to the day before this.
export const DEFAULT_CLOCK = "2026-11-07T08:00:00Z";
// The longest segments (every exercise and set of a day) take about 16 minutes. Maestro can hang
// on a step without timing out (Android eraseText), so a segment past this is INFRA. 20 minutes,
// not 30: a hung segment is a device's trouble, and rn2native run restarts the device and retries it.
const SEGMENT_TIMEOUT_MS = 20 * 60 * 1000;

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
const lines = (text: string) => text.split("\n").filter((line) => line.trim());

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

/**
 * Whether a failed bin/e2e run failed for the device or driver rather than the app. Healthy runs
 * log "Failed to connect" while the driver starts, so the failed step in Maestro's debug output
 * decides: an assertion or a missing element is the app's failure (FAIL), unless a system dialog
 * about another app covered the screen (showsForeignSystemDialog).
 */
export const isInfraFailure = (output: string): boolean => {
  if (/no booted|seeding failed|maestro: command not found/i.test(output)) return true;
  const debug = output.match(/\/[^\s]*\.maestro\/tests\/[0-9_-]+/)?.[0];
  // Another app's "isn't responding" dialog over ours: the emulator, not the app, failed the step.
  if (debug && showsForeignSystemDialog(debug)) return true;
  const failed = debug ? failedSteps(debug) : [];
  // No step failed, and the driver died under the one running: the device's trouble.
  if (debug && !failed.length && driverDiedIn(debug)) return true;
  return classifyFailure(failed, output) === "INFRA";
};

/** A flow id in shared/e2e/flows, or a path to a flow file (checkpoint flows in shared/e2e/checkpoints/). */
export const flowFile = (flow: string): string => (/\.ya?ml$/.test(flow) ? resolve(process.env.RN2NATIVE_CALLER_CWD ?? process.cwd(), flow) : join(FLOWS, `${flow}.yaml`));
const flowName = (flow: string) => basename(flow).replace(/\.ya?ml$/, "");

/**
 * A native probe's persisted.json, from the `mm-parity` instance; null for RN (it has none). Read
 * with the RN repo's device helpers, as bin/parity-pull reads the other records, in a child process
 * so this module loads without the submodule.
 */
const nativePersisted = (device: Device): string | null => {
  const script = [
    `import { parseDevice, pullMmkv } from ${JSON.stringify(join(RN, "bin/lib/device-files.mjs"))};`,
    `import { readMmkv } from ${JSON.stringify(join(RN, "bin/lib/mmkv-reader.mjs"))};`,
    `const file = pullMmkv(parseDevice(process.argv[1]), "mm-parity");`,
    `process.stdout.write((file && readMmkv(file)["persisted.json"]?.value) || "");`,
  ].join("\n");
  const read = spawnSync(process.execPath, ["--input-type=module", "-e", script, `${device.platform}:${device.id}`], { encoding: "utf8" });
  const value = read.status === 0 ? read.stdout : "";
  return value ? `${JSON.stringify(JSON.parse(value), null, 2)}\n` : null;
};

/**
 * Why `root`'s reference/rn checkout isn't the commit `root`'s HEAD pins, or null. `git pull` moves
 * the pin but not the submodule, and an old checkout's scripts fail in ways that look like app or
 * device failures. A worktree's export (marked .rn2native-export) is kept current by `rn2native checkpoint start`.
 */
export const staleReference = (root: string): string | null => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout?.trim() ?? "";
  const pinned = git(root, "ls-tree", "HEAD", "reference/rn").split(/\s+/)[2];
  const dir = join(root, "reference/rn");
  if (!pinned || existsSync(join(dir, ".rn2native-export"))) return null;
  const actual = git(dir, "rev-parse", "HEAD");
  return actual === pinned ? null : `reference/rn is at ${actual.slice(0, 12)}, not the pinned ${pinned.slice(0, 12)}: run git submodule update reference/rn`;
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

/** The file of the fixture a run seeds first (the flow's `# fixture:`, else BASELINE_FIXTURE), or undefined. */
export const runFixture = (flowText: string, flowPath: string): string | undefined => {
  const name = flowText.match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1] ?? BASELINE_FIXTURE;
  const source = fixtureSource(name, flowPath, RN, ROOT);
  if (source.kind === "own") return source.path;
  return source.kind === "rn" ? join(RN, ".maestro/fixtures", `${name}.json`) : undefined;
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
    segments[0] = { ...segments[0], yaml: `# fixture: ${BASELINE_FIXTURE}\n${segments[0].yaml}` };
  }
  const work = mkdtempSync(join(tmpdir(), `parity-${flow}-`));
  mkdirSync(out, { recursive: true });
  const checkpoints: Checkpoint[] = [];
  // Seeding a fixture resets the probe's records. Without one, the device keeps the records of
  // earlier runs, so the first window starts from what's there now.
  const pullTrace = (name: string): string[] | null => {
    const dir = join(work, name);
    const pull = rnScript("bin/parity-pull", [dir, "--device", `${device.platform}:${device.id}`], { encoding: "utf8" });
    return pull.status === 0 ? lines(readFileSync(traceFile(dir), "utf8")) : null;
  };
  // Seeding resets the probe's records; this only matters if a seed is ever skipped.
  let previous: string[] = segments[0]?.yaml.startsWith("# fixture:") ? [] : (pullTrace("pull-before") ?? []);
  try {
    for (const segment of segments) {
      const name = `${String(segment.index + 1).padStart(2, "0")}-${segment.checkpoint}`;
      const segmentPath = join(work, `${flow}-${name}.yaml`);
      // A fixture RN doesn't have is seeded here, with the segment's mocks, by RN's own seeder;
      // bin/e2e then runs the segment without the header (and without mocks: they need a fixture).
      const named = segment.index === 0 ? segment.yaml.match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1] : undefined;
      const source = named ? fixtureSource(named, flowPath, RN, ROOT) : null;
      writeFileSync(segmentPath, source?.kind === "own" ? segment.yaml.replace(/^#\s*fixture:.*\n/m, "") : segment.yaml);

      // Mocks go with the seeding, which only the first segment does.
      const seedArgs =
        segment.index === 0
          ? [
              ...mocks,
              ...(holds.length ? ["--hold", holds.join(",")] : []),
              ...(empties.length ? ["--empty", empties.join(",")] : []),
              ...(fails.length ? ["--fail", fails.join(",")] : []),
            ]
          : [];
      if (source?.kind === "own") {
        const seed = rnScript("bin/seed-legacy-fixture", [source.path, "--device", `${device.platform}:${device.id}`, "--merge", ...seedArgs], { encoding: "utf8" });
        writeFileSync(join(out, `${name}-seed.log`), `${seed.stdout ?? ""}${seed.stderr ?? ""}`);
        if (seed.status !== 0) return { status: "INFRA", failures: [{ id: "seed-failed", message: `${flow}: seeding ${named} failed; see ${join(out, `${name}-seed.log`)}` }], checkpoints };
      }
      const e2eArgs = source?.kind === "own" ? [] : seedArgs;
      const e2e = rnScript("bin/e2e", ["--device", device.id, ...e2eArgs, segmentPath], {
        encoding: "utf8",
        timeout: SEGMENT_TIMEOUT_MS,
        killSignal: "SIGINT",
      });
      writeFileSync(join(out, `${name}.log`), `${e2e.stdout ?? ""}${e2e.stderr ?? ""}`);
      // Maestro's debug output (~/.maestro/tests/…, named in the log) records the flow's env, the
      // test account's email and password among it, and the logs send readers there.
      const debugDir = `${e2e.stdout ?? ""}${e2e.stderr ?? ""}`.match(/\/[^\s]*\.maestro\/tests\/[0-9_-]+/)?.[0];
      if (debugDir) scrubDir(debugDir);
      if (e2e.error || e2e.signal) {
        return {
          status: "INFRA",
          failures: [{ id: "driver-failed", message: `${flow} segment ${name} hung for ${SEGMENT_TIMEOUT_MS / 60000} minutes and was stopped` }],
          checkpoints,
        };
      }
      if (e2e.status !== 0) {
        // Driver and device failures say nothing about the app: INFRA, so they're retried, not judged.
        const infra = isInfraFailure(`${e2e.stdout}${e2e.stderr}`);
        return {
          status: infra ? "INFRA" : "FAIL",
          failures: [{ id: infra ? "driver-failed" : "flow-failed", message: `${flow} segment ${name} failed; see ${join(out, `${name}.log`)}` }],
          checkpoints,
        };
      }

      sleep(SETTLE_MS);
      const pulled = join(work, `pull-${name}`);
      const pull = rnScript("bin/parity-pull", [pulled, "--device", `${device.platform}:${device.id}`], { encoding: "utf8" });
      if (pull.status !== 0) {
        return { status: "INFRA", failures: [{ id: "probe-empty", message: `${name}: ${(pull.stderr || pull.stdout).trim()}` }], checkpoints };
      }

      const dir = join(out, name);
      mkdirSync(dir, { recursive: true });
      const full = lines(readFileSync(traceFile(pulled), "utf8"));
      const window = traceWindow(previous, full);
      previous = full;
      writeFileSync(join(dir, "state.json"), readFileSync(join(pulled, "state.json")));
      writeFileSync(join(dir, "trace-full.jsonl"), full.length ? `${full.join("\n")}\n` : "");
      writeFileSync(join(dir, "trace.jsonl"), window.length ? `${window.join("\n")}\n` : "");
      // The screen at this point, for the visual gate (screen.ts).
      captureScreen(device.id, dir);
      checkpoints.push({ index: segment.index, checkpoint: segment.checkpoint, dir: name, traceLines: window.length });
    }
    // What the journey left in storage, for the persisted-state comparator. A native probe writes
    // persisted.json (rn2native-parity-persisted/1) next to its other records: native apps keep progress
    // in their own database, not in the RN storage. RN's probe has no such key, so RN storage is
    // dumped; dump-legacy-fixture replaces tokens and personal fields.
    const native = nativePersisted(device);
    if (native) {
      writeFileSync(join(out, "persisted.json"), native);
    } else {
      const dump = rnScript("bin/dump-legacy-fixture", [work, "--name", "persisted", "--device", `${device.platform}:${device.id}`], { encoding: "utf8" });
      if (dump.status !== 0) {
        return { status: "INFRA", failures: [{ id: "storage-dump-failed", message: (dump.stderr || dump.stdout).trim() }], checkpoints };
      }
      writeFileSync(join(out, "persisted.json"), readFileSync(join(work, "persisted.json")));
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
/** The screen a capture's state is on (RN's route, e.g. "flowIntro"), or null. */
const routeOf = (state: { route?: { current?: unknown } }): string | null => (typeof state.route?.current === "string" ? state.route.current : null);

/**
 * Compares a candidate run with its reference, checkpoint by checkpoint. `unported` names screens
 * (manifest `screens`, e.g. "FlowIntro") another feature owns and hasn't ported on the platform: a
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
  if (!existsSync(join(RN, "bin/e2e"))) finish(command, "BLOCKED", [{ id: "reference-missing", message: "reference/rn is empty; run git submodule update --init" }], null);
  const stale = staleReference(ROOT);
  if (stale) finish(command, "BLOCKED", [{ id: "reference-stale", message: stale }], null);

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
