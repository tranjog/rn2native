// rn2native flow run <flow> --device <id> --app rn|native [--record] (tooling-contract.md §2).
//
// Seeds the flow's fixture (merged, with the parity clock), then runs it with Maestro, its debug
// output, screenshots and report in the run's own directory. Maestro 2.11 picks the driver port per
// device, so the device lock is what keeps runs apart. The test account comes from accountEnv();
// everything saved is redacted.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { parseAllDocuments } from "yaml";

import { accountEnv, accountSecrets, redact, scrubDir } from "./account.ts";
import { appId, checkLock, deviceDir, platformOf, readInstalled, rel, sdkTool, sleep, toolId } from "./device.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, parseArgs, run, stamp, writeArtifact } from "./util.ts";
import { seedFixture } from "./app.ts";
import { failedSteps, infraCause, maestroFailures, withScratchTmp } from "./maestro.ts";

export const FLOWS_DIR = "shared/e2e/flows";
/** The parity runs' clock (src/parity/run.ts DEFAULT_CLOCK). */
export const DEFAULT_CLOCK = "2026-11-07T08:00:00Z";
// Maestro can hang on a step without timing out (Android eraseText).
const FLOW_MINUTES = 30;
// screenrecord stops by itself after 180 s.
const ANDROID_RECORD_SECONDS = 180;

/** A flow id in shared/e2e/flows, or a path to a flow file (checkpoint flows). */
export const resolveFlow = (flow: string): string => {
  const path = /\.ya?ml$/.test(flow) ? resolve(process.env.RN2NATIVE_CALLER_CWD ?? ROOT, flow) : join(ROOT, FLOWS_DIR, `${flow}.yaml`);
  if (!existsSync(path)) throw new Stop("BLOCKED", { id: "unknown-flow", message: `no flow ${flow} (an id in ${FLOWS_DIR}/ or a .yaml path)` });
  return path;
};

/**
 * Whether the flow's first command is `launchApp` with `clearState: true`: it starts signed out
 * (neither app has a user or email then), so signing in before it is wasted, and it never needs
 * the sign-out subflow (#116).
 */
export const startsSignedOut = (text: string): boolean => {
  const docs = parseAllDocuments(text);
  const commands = docs.at(-1)?.toJS() as unknown;
  const first = Array.isArray(commands) ? (commands[0] as { launchApp?: { clearState?: boolean } } | undefined) : undefined;
  return first?.launchApp?.clearState === true;
};

/** `# fixture: <name>` from the flow's header, if any. */
export const flowFixture = (text: string): string | null => text.split(/^---$/m)[0].match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1] ?? null;

export type MaestroRun = { status: "PASS" | "FAIL" | "INFRA"; failures: Failure[]; dir: string; seconds: number };

/** Runs one flow file with Maestro on `id`, output under `dir` (repo-relative). */
export const runMaestro = (id: string, flowPath: string, dir: string, extraEnv: Record<string, string> = {}, minutes = FLOW_MINUTES): MaestroRun => {
  const full = join(ROOT, dir);
  // Maestro runs in it: a missing cwd is ENOENT, which would read as "maestro not found".
  mkdirSync(full, { recursive: true });
  const platform = platformOf(id);
  const started = Date.now();
  const outcome = withScratchTmp({ ...process.env, ...accountEnv(), ...extraEnv }, (env) =>
    run(
      "maestro",
    ["--device", toolId(id), "test", "--no-ansi", "--debug-output", join(full, "debug"), "--flatten-debug-output", "--test-output-dir", join(full, "output"), "--format", "JUNIT", "--output", join(full, "report.xml"), "-e", `APP_ID=${appId(platform)}`, flowPath],
      { cwd: full, env, timeoutMinutes: minutes },
    ),
  );
  const secrets = accountSecrets();
  writeArtifact(join(full, "maestro.log"), redact(`${outcome.stdout}\n--- stderr ---\n${outcome.stderr}`, secrets));
  scrubDir(full, secrets);
  const seconds = Math.round((Date.now() - started) / 1000);
  const log = join(dir, "maestro.log");
  if (outcome.status === 0) return { status: "PASS", failures: [], dir, seconds };
  if (outcome.missing) return { status: "INFRA", failures: [{ id: "driver-failed", message: "maestro not found: rn2native doctor" }], dir, seconds };
  if (outcome.timedOut) return { status: "INFRA", failures: [{ id: "driver-failed", message: `${basename(flowPath)} ran past ${minutes} minutes and was stopped`, artifact: log }], dir, seconds };
  const report = existsSync(join(full, "report.xml")) ? readFileSync(join(full, "report.xml"), "utf8") : "";
  const reported = maestroFailures(report);
  const messages = (reported.length ? reported : failedSteps(join(full, "debug"))).map((m) => redact(m, secrets));
  const cause = infraCause(messages, `${outcome.stdout}\n${outcome.stderr}`, join(full, "debug"));
  if (cause === "driver")
    return { status: "INFRA", failures: [{ id: "driver-failed", message: `the Maestro driver failed${messages[0] ? `: ${messages[0]}` : ""}; rn2native device doctor`, artifact: log }], dir, seconds };
  if (cause === "system-dialog")
    return {
      status: "INFRA",
      failures: [{ id: "system-dialog", message: `another app's "isn't responding" dialog covered the app (the device is overloaded or still booting)`, artifact: log }],
      dir,
      seconds,
    };
  return {
    status: "FAIL",
    failures: (messages.length ? messages : ["the flow failed; see the log"]).map((message) => ({ id: "flow-failed", message, artifact: log })),
    dir,
    seconds,
  };
};

// --- Recording ----------------------------------------------------------------------------

type Recording = { path: string; stop: () => void };

const startRecording = (id: string, path: string): Recording => {
  const target = toolId(id);
  writeArtifact(path, "");
  if (platformOf(id) === "ios") {
    const child = spawn("xcrun", ["simctl", "io", target, "recordVideo", "--codec=h264", "--force", path], { stdio: "ignore" });
    return { path, stop: () => stopChild(child) };
  }
  const remote = "/sdcard/rn2native-flow.mp4";
  const child = spawn(sdkTool("adb"), ["-s", target, "shell", "screenrecord", "--time-limit", String(ANDROID_RECORD_SECONDS), remote], { stdio: "ignore" });
  return {
    path,
    stop: () => {
      // SIGINT makes screenrecord finish the file.
      spawnSync(sdkTool("adb"), ["-s", target, "shell", "pkill", "-INT", "screenrecord"], { timeout: 10_000 });
      stopChild(child);
      spawnSync(sdkTool("adb"), ["-s", target, "pull", remote, path], { timeout: 120_000 });
      spawnSync(sdkTool("adb"), ["-s", target, "shell", "rm", "-f", remote], { timeout: 10_000 });
    },
  };
};

/** SIGINT, then waits (bounded) for the process to exit so the video is finalized. */
const stopChild = (child: ChildProcess) => {
  if (child.exitCode !== null || !child.pid) return;
  child.kill("SIGINT");
  for (let waited = 0; waited < 15_000; waited += 250) {
    try {
      process.kill(child.pid, 0);
    } catch {
      return;
    }
    sleep(250);
  }
  child.kill("SIGKILL");
};

const pngs = (root: string, dir: string): string[] =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir)).flatMap((name) => {
        const path = join(dir, name);
        return statSync(join(root, path)).isDirectory() ? pngs(root, path) : name.endsWith(".png") ? [path] : [];
      })
    : [];

// --- Command ------------------------------------------------------------------------------

const flowRun = (args: string[]): Result => {
  const usage = "rn2native flow run <flow> --device <id> --app rn|native [--record] [--access <level|json>] [--backup empty] [--clock <iso>]";
  const { options, flags, positional } = parseArgs(args, ["device", "app", "access", "backup", "clock"], ["record"]);
  const [flow] = positional;
  if (!flow || positional.length !== 1 || !options.device || !["rn", "native"].includes(options.app ?? "")) throw new UsageError(usage);
  const id = options.device;
  checkLock(id);
  const installed = readInstalled(id);
  if (installed && installed.app !== options.app)
    throw new Stop("BLOCKED", { id: "app-mismatch", message: `${id} has the ${installed.app} app (installed ${installed.installed_at}), not ${options.app}` });
  const path = resolveFlow(flow);
  const name = basename(path).replace(/\.ya?ml$/, "");
  const dir = join(deviceDir(id), "flows", `${stamp()}-${options.app}-${name}`);
  const fixture = flowFixture(readFileSync(path, "utf8"));
  if (fixture) {
    const seed = seedFixture(id, fixture, { merge: true, clock: options.clock ?? DEFAULT_CLOCK, access: options.access, backup: options.backup }, dir);
    if (seed) return result("flow run", "INFRA", [seed], { flow: name, app: options.app }, { artifacts: dir });
  } else if (options.access || options.backup) {
    throw new UsageError("--access and --backup are seeded with the flow's fixture; this flow has no `# fixture:`");
  }
  const recording = flags.has("record") ? startRecording(id, join(ROOT, dir, `${name}.mp4`)) : null;
  let outcome: MaestroRun;
  try {
    outcome = runMaestro(id, path, dir);
  } finally {
    recording?.stop();
  }
  return result(
    "flow run",
    outcome.status,
    outcome.failures,
    { flow: name, app: options.app, device: id, fixture, seconds: outcome.seconds, screenshots: pngs(ROOT, dir).filter((p) => !p.includes("/debug/")), recording: recording ? rel(recording.path) : null },
    { artifacts: dir },
  );
};

export const flowCommand = (args: string[]): Result => {
  const [sub, ...rest] = args;
  if (sub === "run") return flowRun(rest);
  if (sub === "status" || sub === "packet") throw new Stop("BLOCKED", { id: "not-implemented", message: `rn2native flow ${sub} isn't built yet (#6)` });
  throw new UsageError("rn2native flow run <flow> --device <id> --app rn|native [--record]");
};
