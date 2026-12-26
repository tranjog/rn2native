// Reading Maestro's results. Shared by rn2native flow run and rn2native parity.

import { appIdentity } from "../app.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Driver and device failures say nothing about the app, so they're INFRA (retried, not judged).
 * Healthy runs log "Failed to connect" while the driver starts, so the debug log can't decide this:
 * a failed step in the report (an assertion, a missing element) is the app's failure.
 */
export const DRIVER_FAILURE = /DeviceServerDiedException|UNAVAILABLE: io exception|Failed to connect to \/127\.0\.0\.1|XCUITest driver|Unable to launch app|not connected to any device|device offline|driver (?:failed|did not start)/i;

export const classifyFailure = (reportMessages: string[], output: string): "FAIL" | "INFRA" =>
  reportMessages.length ? (reportMessages.every((m) => DRIVER_FAILURE.test(m)) ? "INFRA" : "FAIL") : DRIVER_FAILURE.test(output) || !output.trim() ? "INFRA" : "FAIL";

/**
 * A system dialog saying some other app stopped responding ("Pixel Launcher isn't responding",
 * "System UI keeps stopping"), in a screen hierarchy Maestro saved: the emulator is struggling, and
 * the dialog covers the app under test. Not the app's own ANR, which is its failure.
 */
const DIALOG = /"text"\s*:\s*"([^"]*?)\s*(?:isn['’]t responding|keeps stopping)"/gi;

/** Whether a screen hierarchy's text holds such a dialog for an app other than `appName`. */
export const foreignDialogIn = (text: string, appName = appIdentity().name): boolean =>
  [...text.matchAll(DIALOG)].some(([, who]) => who.toLowerCase() !== appName.toLowerCase());

/** Whether a Maestro debug output directory's screen hierarchies show a dialog for another app. */
export const showsForeignSystemDialog = (dir: string): boolean => {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return showsForeignSystemDialog(path);
    return name.endsWith(".json") && foreignDialogIn(readFileSync(path, "utf8"));
  });
};

/**
 * The driver dying mid-step, in a Maestro debug directory's `maestro.log`: the step is left RUNNING,
 * not FAILED, so `failedSteps` finds nothing, and the run's output doesn't carry the exception
 * (`DeviceServerDiedException` during an inputText). Not
 * "Failed to connect", which healthy runs log while the driver starts.
 */
export const DRIVER_DIED = /DeviceServerDiedException|DEADLINE_EXCEEDED|UNAVAILABLE: io exception|device offline/;

export const driverDiedIn = (dir: string): boolean => {
  const log = join(dir, "maestro.log");
  return existsSync(log) && DRIVER_DIED.test(readFileSync(log, "utf8"));
};

/**
 * Why a failed run is the device's or the driver's failure rather than the app's, or null:
 *   "driver"         the driver failed (classifyFailure), or died mid-step with no failed step
 *   "system-dialog"  a step failed under another app's "isn't responding" dialog
 */
export const infraCause = (messages: string[], output: string, debugDir: string): "driver" | "system-dialog" | null => {
  if (classifyFailure(messages, output) === "INFRA" || (!messages.length && driverDiedIn(debugDir))) return "driver";
  if (messages.length && showsForeignSystemDialog(debugDir)) return "system-dialog";
  return null;
};

const SCRATCH_PREFIX = "rn2native-scratch-tmp-";
/** How long a scratch directory must go unwritten before a later run may remove it. */
const SCRATCH_IDLE_MS = 10 * 60 * 1000;

/** The newest modification time anywhere under `path` (a directory's own mtime misses deeper writes). */
const newestMtime = (path: string): number => {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(stat.mtimeMs, ...readdirSync(path).map((name) => newestMtime(join(path, name))));
};

const runningCommandLines = (): string => spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" }).stdout ?? "";

/**
 * Removes earlier runs' scratch directories that came back after withScratchTmp removed them:
 * Maestro leaves its iOS driver's xcodebuild running, and it writes the run's .xcresult into its
 * output directory for a while after Maestro exits, recreating it (~190MB). A directory a running
 * process names (that xcodebuild's -xctestrun path) or that changed in the last ten minutes is kept.
 */
export const sweepScratchTmp = (base = tmpdir(), now = Date.now(), inUse = runningCommandLines()) => {
  for (const name of readdirSync(base)) {
    if (!name.startsWith(SCRATCH_PREFIX) || inUse.includes(name)) continue;
    const dir = join(base, name);
    try {
      if (now - newestMtime(dir) >= SCRATCH_IDLE_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone already, or being written: a later run sweeps it.
    }
  }
};

/**
 * Runs `body` with an environment whose temp directory is a fresh one of its own, removed when it
 * returns or throws. Maestro's iOS driver leaves its xcodebuild output (~190MB a run,
 * `maestro_xctestrunner_xcodebuild_output*`) and a driver workspace in java.io.tmpdir, and RN's
 * bin scripts leave an `mm-pull-*` per pulled file in TMPDIR; neither ever deletes them (26G in a
 * day of runs, 2026-12-05). The JVM on macOS ignores TMPDIR, so MAESTRO_OPTS sets java.io.tmpdir.
 * What the driver writes after the removal is swept by a later run (sweepScratchTmp).
 */
export const withScratchTmp = <T>(env: NodeJS.ProcessEnv, body: (env: NodeJS.ProcessEnv) => T): T => {
  sweepScratchTmp();
  const dir = mkdtempSync(join(tmpdir(), SCRATCH_PREFIX));
  try {
    return body({ ...env, TMPDIR: `${dir}/`, MAESTRO_OPTS: [env.MAESTRO_OPTS, `-Djava.io.tmpdir=${dir}`].filter(Boolean).join(" ") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Failure messages from Maestro's JUnit report. */
export const maestroFailures = (xml: string): string[] =>
  [...xml.matchAll(/<failure[^>]*?(?:message="([^"]*)")?[^>]*>([\s\S]*?)<\/failure>/g)].map(([, message, body]) => unescapeXml(message || body).trim().split("\n")[0]).filter(Boolean);

const unescapeXml = (text: string) =>
  text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

/** Failed steps' error messages from the commands*.json files in a Maestro debug output directory. */
export const failedSteps = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return failedSteps(path);
    if (!/^commands.*\.json$/.test(name)) return [];
    try {
      const commands = JSON.parse(readFileSync(path, "utf8")) as Array<{ metadata?: { status?: string; error?: { message?: string } } }>;
      return commands.filter((c) => c.metadata?.status === "FAILED").map((c) => c.metadata?.error?.message ?? "a step failed");
    } catch {
      return [];
    }
  });
};
