// rn2native run <feature> [--platform ios|android|both] [--until <step>] [--max-steps <n>] [--dry-run]
//
// Chains the pipeline (#45): reads the feature's state from its branch (rn2native status), takes the next
// action, and reads the state again, until the PR is open or the owner is needed. Agent steps run
// through `rn2native agent run` in a fresh process, judged by their verified handoff (#36). An owner step
// stops with BLOCKED awaiting-owner and the exact command; re-running after it continues where it
// stopped, since every step's fact is on the branch. A step whose fact doesn't appear after two
// tries stops with BLOCKED no-progress. A step that failed for its device (deviceTrouble) gets the
// device cold-restarted once and runs again, without counting as a try; so does a failed Android RN
// capture (the reference app is frozen, so a capture that fails is most often the emulator). An agent
// step that lost the network waits for it to come back and runs again (up to NETWORK_RETRIES times),
// one its model's provider rate-limited (HTTP 429) waits 2, 4, then 8 minutes and runs again
// (RATE_LIMIT_RETRIES; the panel's calls wait the same way), and one that stalled or ran out of time
// runs again once, none counting as a try; a port worker
// that stopped after a full gate passed on its tree gets the checkpoint committed for it instead. A step the
// machine keeps failing after that restart (device trouble, an RN capture that fails again) waits
// until the screen is unlocked and the network answers, frees disk if it's low, restarts the device
// and runs again, up to MACHINE_RETRIES times, not as a try (host.ts): the owner lets the Mac sleep or
// drops the network now and then, and a locked screen pauses the run, costing no retries, until the
// Mac has stayed awake behind it for ten minutes. On macOS the
// run holds `caffeinate -i -s`, so idle sleep (and system sleep on power) doesn't stall captures and
// devices between agent steps. A worker's escalation that a choice can settle (panel.ts) goes to a
// panel of agents instead of the owner: its choice is applied and recorded for the owner to confirm
// in the PR, and the step runs again with the choice as guidance. It first
// merges main into the feature when the branch lacks it, and before a port step retakes the RN
// captures its journey compares with that have no screens (for the visual gate). Before each step it
// shuts down the devices of the platform that step doesn't use (both, for plan, scaffold and the PR),
// and every device when it stops: the step boots what it needs, and idle devices only fill swap.
// Before all that it clears the last runs' Maestro debug output, and rn2native ci's worktree unless that
// holds a build of this feature's branch or an rn2native ci is using it (host.ts cleanBeforeFeature).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { approveAllCommand } from "./decision.ts";
import { device, shutdownPlatform } from "./device.ts";
import { sync } from "./feature.ts";
import { blockedMessage, entryBlockers, reachability } from "./entry.ts";
import { loadManifest } from "./manifest.ts";
import { RATE_LIMIT_RETRIES, agentRun, rateLimited, waitRateLimit } from "./agent.ts";
import { isCommitted } from "./checkpoint.ts";
import { checkpointCommit } from "./commit.ts";
import { latestRun } from "./gate.ts";
import { journeyFlows } from "./journey.ts";
import { type Choice, type PanelOutcome, PANEL_REASONS, escalationOf, guidanceFor, panelDeps, readChoices, settle } from "./panel.ts";
import { cleanBeforeFeature, freeDisk, waitUntilReady } from "./host.ts";
import { pr } from "./pr.ts";
import { captureReference, referenceDevice } from "./rnref.ts";
import { type Failure, type Result, type Status, Stop, UsageError, result } from "./result.ts";
import { type Facts, type Next, type StepName, nextAction, readState } from "./status.ts";
import { ROOT, parseArgs, platformArg, run as runProcess } from "./util.ts";
import { featureRoot, worktreePath } from "./worktree.ts";
import { holdMessage, pendingShared } from "./shared-hold.ts";
import { planPath } from "./lock.ts";
import { deferredLock, testsLock } from "./tests.ts";
import type { Platform } from "./paths.ts";
import { tool } from "../home.ts";

const STEPS: StepName[] = ["plan", "scaffold", "tests", "reference", "port", "pr"];
const DEFAULT_MAX_STEPS = 40;
/** Tries of one step before its missing fact counts as no progress. */
export const STEP_TRIES = 2;
/** Rounds of repairs after the PR's local checks failed, before the run stops on them. */
export const CHECK_REPAIRS = 2;

/** The platform a local check (`rn2native ci`) belongs to; null for one about both (generated code, the manifest). */
const checkPlatform = (check: string): "ios" | "android" | null =>
  /^(ios|lint-swift)$|swift/.test(check) ? "ios" : /^(android|lint-kotlin)$|kotlin/.test(check) ? "android" : null;

/**
 * The repair steps for local checks that failed when the PR was opened: port-implement on each
 * affected platform's last checkpoint, which lands the fix as a repair commit (checkpoint commit
 * after a full gate). Empty when no failure is a local check.
 */
export const checkRepairs = (feature: string, facts: Facts, failures: Failure[], platforms: RunOptions["platforms"]): Next[] => {
  const failed = failures.filter((f) => f.id === "check-failed");
  if (!failed.length) return [];
  return platforms.flatMap((platform) => {
    const own = failed.filter((f) => [platform, null].includes(checkPlatform(String((f as { check?: string }).check ?? ""))));
    const checkpoint = facts.checkpoints.filter((cp) => cp.platforms.includes(platform)).at(-1)?.name;
    if (!own.length || !checkpoint) return [];
    const list = own.map((f) => `- ${f.message}${f.artifact ? ` (log: ${f.artifact})` : ""}`).join("\n");
    const input = `${feature} ${checkpoint} ${platform}\n\nRepair: every checkpoint is committed, and the local checks \`rn2native pr open\` runs (\`rn2native ci --tier pr\`) failed:\n${list}\nFix what they report on ${platform} and land it as a repair commit on this checkpoint: gate, then \`rn2native checkpoint commit\`. Don't open the PR; the run does.`;
    return [{ who: "agent" as const, step: "port" as const, checkpoint, platform, skill: "port-implement", input, command: null, reason: "the PR's local checks failed" }];
  });
};

export type RunOptions = {
  platforms: Array<"ios" | "android">;
  until: StepName | null;
  maxSteps: number;
  dryRun: boolean;
  /** A lane of `rn2native run --parallel`: the other platform's lane runs beside it, so its devices are left alone. */
  lane?: boolean;
  /** The next feature's plan, run beside another feature's lanes (`--ahead`): it uses no device and shuts none down. */
  ahead?: boolean;
};
export type RunDeps = {
  facts: () => Facts;
  agent: (next: Next) => Result;
  prOpen: (runId: string) => Result;
  /** `rn2native reference capture <args>` on the platform's RN reference device (rnref.ts). */
  capture: (args: string[], platform: "ios" | "android") => Result;
  /** Cold-restarts the device `next` ran on; the device's id, or null when it can't. */
  recover?: (next: Next) => string | null;
  /**
   * The RN captures a port step's journey compares with that have no screen at some capture point
   * (taken before the runner kept screens, #158), as `rn2native reference capture` arguments.
   */
  screenless?: (next: Next) => string[][];
  /** Shuts down a platform's idle devices (shutdownPlatform); the ids it shut down. */
  idle?: (platform: "ios" | "android") => string[];
  /** Waits for the models' host to answer again; whether it did within the wait (waitForNetwork). */
  waitForNetwork?: () => boolean;
  /** Waits out a model provider's rate limit before retry `retry` (1-based; agent.ts waitRateLimit). */
  waitRateLimit?: (retry: number) => void;
  /**
   * A lane's reason to hold `next` until the other lane gets further (the Android lane's tests wait
   * for the iOS lane to lock the checkpoint's shared flow); null when it can go.
   */
  holdFor?: (next: Next, facts: Facts) => string | null;
  /** Waits a while for the other lane; false when that lane has stopped, so the hold won't lift. */
  waitForLane?: () => boolean;
  /**
   * Whether the tests step's agent already wrote, checked and reviewed the tests, and only the lock
   * is left (the Android lane's lock, deferred until iOS locks the shared flow: tests.ts deferredLock).
   */
  deferredLock?: (next: Next) => boolean;
  /** `rn2native tests lock` for the step's scope, run by the lane itself. */
  lockTests?: (next: Next) => Result;
  /** Waits until the screen is unlocked and the network answers (host.ts waitUntilReady); whether it got there. */
  waitUntilReady?: () => boolean;
  /** Frees disk when it's low before a step the machine failed runs again (host.ts freeDisk). */
  freeDisk?: () => void;
  /**
   * `rn2native checkpoint commit` for a port step whose worker stalled or ran out of time after a full gate
   * passed on its current tree; null when the checkpoint is committed already or never started.
   */
  commitPassed?: (next: Next) => Result | null;
  /** Puts an agent step's escalation to the panel (panel.ts); null when the panel doesn't settle its kind. */
  settle?: (next: Next, outcome: Result) => PanelOutcome | null;
};

/** The platforms a step uses no device of: the other one for a platform's step, else both. */
export const unusedPlatforms = (next: Next): Array<"ios" | "android"> =>
  (["ios", "android"] as const).filter((p) => p !== next.platform);

/** Whether a capture has a capture point with neither a screen nor the reason it has none. */
export const lacksScreens = (dir: string): boolean =>
  existsSync(join(dir, "run.json")) &&
  readdirSync(dir).some(
    (name) => /^\d\d-/.test(name) && existsSync(join(dir, name, "state.json")) && !existsSync(join(dir, name, "screen.png")) && !existsSync(join(dir, name, "screen-error.txt")),
  );

/** The journey's flows for a port step whose RN capture lacks screens (lacksScreens): `rn2native reference capture` arguments. */
export const screenlessCaptures = (root: string, feature: string, checkpoint: string, platform: "ios" | "android"): string[][] =>
  journeyFlows({ root, feature, checkpoint, platform })
    .filter((f) => lacksScreens(f.reference))
    .map((f) => (f.id.includes("/") ? f.id.split("/") : [f.id]));

/** Failures that say the device or its driver went wrong, not the app or the code. */
const DEVICE_FAILURES = new Set(["driver-failed", "probe-empty", "device-offline", "boot-timeout", "install-failed", "seed-failed", "storage-dump-failed"]);

/** A model call that couldn't reach its host, as pi and Node report it, or a gh call (gh.ts) that gave up on GitHub. */
const NETWORK = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|CONNECT_TIMEOUT|Connection error|socket hang up|error connecting|TLS handshake timeout/i;
/** Times one step waits for the network and runs again before its INFRA stops the run. */
export const NETWORK_RETRIES = 3;
/** Times one step the machine keeps failing waits for the Mac and runs again, after its device restart. */
export const MACHINE_RETRIES = 3;

/** Whether an agent step stopped because it lost the network. */
export const networkTrouble = (outcome: Result): boolean => outcome.status === "INFRA" && outcome.failures.some((f) => NETWORK.test(f.message));

/**
 * `read()`, waiting for the network and reading again while it fails for GitHub (up to `tries` waits).
 * The run's state reads whether the feature's PR is open between steps; a drop there stopped whole
 * runs (2026-11-29) though nothing of the feature had failed.
 */
export const readThroughDrops = <T>(read: () => T, wait: () => boolean, tries = NETWORK_RETRIES): T => {
  for (let waited = 0; ; waited++) {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof Stop) || error.status !== "INFRA" || !NETWORK.test(error.failure.message) || waited >= tries || !wait()) throw error;
    }
  }
};

/** Whether an agent step stalled or ran out of time (agent.ts): worth one more run, as the worker picks up its uncommitted work. */
export const stallTrouble = (outcome: Result): boolean => outcome.status === "INFRA" && outcome.failures.some((f) => f.id === "agent-stalled" || f.id === "agent-timeout");

/** Whether `outcome` failed for its device: a device failure, or a worker's `infra` escalation. */
export const deviceTrouble = (outcome: Result): boolean =>
  outcome.status !== "PASS" && outcome.failures.some((f) => DEVICE_FAILURES.has(f.id) || (f.id === "escalated" && /\(infra\)/.test(f.message)));

/** The captures a gate found missing (journey's reference-uncaptured): `rn2native reference capture` arguments and platform. */
export const missingCaptures = (failures: Failure[]): Array<{ args: string[]; platform: "ios" | "android" }> =>
  failures.flatMap((f) => {
    const m = f.id === "reference-uncaptured" ? /on (ios|android) at .*reference capture (.+?) --device/.exec(f.message) : null;
    return m ? [{ args: m[2].split(" "), platform: m[1] as "ios" | "android" }] : [];
  });
export type Ran = {
  step: StepName;
  checkpoint?: string;
  platform?: string;
  status: Status;
  artifacts: string | null;
  recovered?: string;
  retake?: string;
  /** Why the step ran again without counting as a try: it lost the network, or stalled. */
  retried?: "network" | "stalled" | "machine" | "rate-limit";
  /** The worker stopped after a full gate passed on its tree, and the run committed the checkpoint itself. */
  committed?: "passed-gate";
  /** The step only locked tests its agent had written beside the other lane (`deferred`). */
  lock?: "deferred";
  /** The panel choice that settled the step's escalation (plans/<feature>.choices). */
  choice?: string;
  /** A port step that repaired what the PR's local checks found. */
  repair?: "checks";
};

/** The next action within `platforms`: other platforms' checkpoint steps are left out. */
export const nextFor = (facts: Facts, platforms: RunOptions["platforms"]): Next => {
  const both = platforms.length === 2;
  const scoped = both ? facts : { ...facts, checkpoints: facts.checkpoints.map((cp) => ({ ...cp, platforms: cp.platforms.filter((p) => platforms.includes(p)) })) };
  const { next } = nextAction(scoped);
  // One platform done: the PR waits for the other (rn2native pr open would say other-platform-pending).
  if (!both && next.step === "pr") return { who: "none", step: null, command: null, reason: `every checkpoint is committed on ${platforms[0]}` };
  return next;
};

const label = (next: Next) => [next.step, next.checkpoint, next.platform].filter(Boolean).join(" ");

export const runLoop = (feature: string, options: RunOptions, deps: RunDeps): { status: Status; failures: Failure[]; data: Record<string, unknown> } => {
  const ran: Ran[] = [];
  let checkRounds = 0;
  const recovered = new Set<string>();
  const retaken = new Set<string>();
  const networkRetries = new Map<string, number>();
  const rateRetries = new Map<string, number>();
  const machineRetries = new Map<string, number>();
  const rerun = new Set<string>();
  const choices: Array<Pick<Choice, "id" | "checkpoint" | "platform" | "chosen" | "rule"> & { title: string; action: string; reason: string }> = [];
  let last = "";
  let tries = 0;
  // Bug decisions never stop the run; every result lists the ones still waiting for the owner.
  const idled: Array<{ before: string; devices: string[] }> = [];
  const idle = (platforms: Array<"ios" | "android">, before: string) => {
    const devices = deps.idle ? platforms.flatMap((p) => deps.idle!(p)) : [];
    if (devices.length) idled.push({ before, devices });
  };
  const stop = (status: Status, failures: Failure[], next: Next | null, reason: string) => {
    // The run is done or needs someone: nothing of its uses a device until it runs again. A lane
    // leaves the other lane's platform alone.
    if (!options.dryRun && !options.ahead) idle(options.lane ? options.platforms : ["ios", "android"], "stop");
    return {
      status,
      failures,
      data: { feature, reason, next, ran, idled, choices, pending_decisions: deps.facts().pendingDecisions ?? [], approve_all: approveAllCommand(feature, deps.facts().pendingDecisions ?? []) },
    };
  };
  for (let step = 0; step < options.maxSteps; step++) {
    const facts = deps.facts();
    const next = nextFor(facts, options.platforms);
    if (next.who === "none") return stop("PASS", [], next, next.reason);
    // --until <step>: steps up to that kind, stopping at the first later kind.
    if (options.until && next.step && STEPS.indexOf(next.step) > STEPS.indexOf(options.until))
      return stop("PASS", [], next, `stopped before ${label(next)} (--until ${options.until})`);
    if (next.who === "owner") return stop("BLOCKED", [{ id: "awaiting-owner", message: `${next.reason}: ${next.command ?? "see reason"}` }], next, "the owner's step");
    if (options.dryRun) return stop("PASS", [], next, `next: ${label(next)}`);
    // A lane holds a step that needs the other lane's work first, without using up a step.
    const hold = deps.holdFor?.(next, facts) ?? null;
    if (hold) {
      if (deps.waitForLane?.()) {
        step--;
        continue;
      }
      return stop("BLOCKED", [{ id: "lane-stopped", message: `${label(next)} waits for ${hold}, and that lane has stopped` }], next, "the other lane stopped");
    }
    // A tests step whose agent's lock was deferred needs only the lock now (the hold above lifted).
    // It counts its own tries: the agent's tries that wrote and deferred the tests aren't the lock's.
    const lockOnly = next.step === "tests" && !!deps.lockTests && (deps.deferredLock?.(next) ?? false);
    const key = lockOnly ? `${label(next)} (deferred lock)` : label(next);
    tries = key === last ? tries + 1 : 1;
    last = key;
    if (tries > STEP_TRIES)
      return stop("BLOCKED", [{ id: "no-progress", message: `${key} ran ${STEP_TRIES} times without its fact appearing on the branch` }], next, "no progress");
    // Free the memory of the platform this step doesn't use; the step boots its own devices. Not in
    // a lane: the other platform's lane is using them.
    if (!options.lane && !options.ahead) idle(unusedPlatforms(next), key);
    // Retake an RN capture from before screens were kept, once a run, so the visual gate has a pair.
    // Report-only: a failed retake is recorded and the port goes on with the capture it had.
    if (next.step === "port" && deps.screenless)
      for (const args of deps.screenless(next)) {
        const id = `${args.join(" ")} ${next.platform}`;
        if (retaken.has(id)) continue;
        retaken.add(id);
        const captured = deps.capture(args, next.platform!);
        ran.push({ step: "reference", checkpoint: args.join(" "), platform: next.platform, status: captured.status, artifacts: captured.artifacts ?? null, retake: "no screens" });
      }
    const outcome =
      next.step === "pr"
        ? deps.prOpen(next.command!.split(" ").pop()!)
        : next.step === "reference"
          ? deps.capture([feature, next.checkpoint!], next.platform!)
          : lockOnly
            ? deps.lockTests!(next)
            : deps.agent(next);
    ran.push({ step: next.step!, checkpoint: next.checkpoint, platform: next.platform, status: outcome.status, artifacts: outcome.artifacts ?? null, ...(lockOnly ? { lock: "deferred" as const } : {}) });
    // The PR's local checks failed (Android Lint, the Swift analyzer and the builds run only there):
    // the port agent repairs each affected platform's last checkpoint, then the PR is opened again.
    if (next.step === "pr" && outcome.status === "FAIL" && checkRounds < CHECK_REPAIRS) {
      const repairs = checkRepairs(feature, facts, outcome.failures, options.platforms);
      if (repairs.length) {
        checkRounds++;
        for (const repair of repairs) {
          const repaired = deps.agent(repair);
          ran.push({ step: "port", checkpoint: repair.checkpoint, platform: repair.platform, status: repaired.status, artifacts: repaired.artifacts ?? null, repair: "checks" });
        }
        last = "";
        continue;
      }
    }
    // The device failed the step: restart it once and run the step again, not as another try. A
    // failed RN capture counts: the reference app doesn't change, so it's most often the emulator.
    const suspectDevice = deviceTrouble(outcome) || (next.step === "reference" && outcome.status === "FAIL");
    if (suspectDevice && !recovered.has(key)) {
      recovered.add(key);
      const restarted = deps.recover?.(next) ?? null;
      if (restarted) {
        ran[ran.length - 1].recovered = restarted;
        last = "";
        continue;
      }
    }
    // The worker lost the network: wait for it and run the step again, not as another try.
    if (networkTrouble(outcome) && (networkRetries.get(key) ?? 0) < NETWORK_RETRIES) {
      networkRetries.set(key, (networkRetries.get(key) ?? 0) + 1);
      if (deps.waitForNetwork?.() ?? false) {
        ran[ran.length - 1].retried = "network";
        last = "";
        continue;
      }
    }
    // The provider rate-limited the worker's model: wait it out and run again, not as another try.
    if (rateLimited(outcome) && (rateRetries.get(key) ?? 0) < RATE_LIMIT_RETRIES) {
      rateRetries.set(key, (rateRetries.get(key) ?? 0) + 1);
      deps.waitRateLimit?.(rateRetries.get(key)!);
      ran[ran.length - 1].retried = "rate-limit";
      last = "";
      continue;
    }
    // The worker stalled or ran out of time after a full gate passed on what it left: commit that
    // rather than run a new worker to gate it again. Anything else (gate-stale, gate-unpassed) reruns.
    if (stallTrouble(outcome) && next.step === "port" && deps.commitPassed?.(next)?.status === "PASS") {
      ran[ran.length - 1].committed = "passed-gate";
      last = "";
      continue;
    }
    // The worker stalled or ran out of time: once more, as it picks up its uncommitted work.
    if (stallTrouble(outcome) && !rerun.has(key)) {
      rerun.add(key);
      ran[ran.length - 1].retried = "stalled";
      last = "";
      continue;
    }
    // The machine failed the step again after its restart, or one that can't be restarted: wait
    // until the screen is unlocked and the network answers, free disk if it's low, restart the
    // device and run again, not as another try (owner 2026-12-05).
    if (suspectDevice && (machineRetries.get(key) ?? 0) < MACHINE_RETRIES && deps.waitUntilReady) {
      machineRetries.set(key, (machineRetries.get(key) ?? 0) + 1);
      if (deps.waitUntilReady()) {
        deps.freeDisk?.();
        const restarted = deps.recover?.(next) ?? null;
        ran[ran.length - 1].retried = "machine";
        if (restarted) ran[ran.length - 1].recovered = restarted;
        last = "";
        continue;
      }
    }
    // A gate that found a reference missing (a manifest flow the last checkpoint completes): capture it, then retry the step.
    const missing = missingCaptures(outcome.failures);
    if (missing.length) {
      for (const capture of missing) {
        const captured = deps.capture(capture.args, capture.platform);
        ran.push({ step: "reference", checkpoint: capture.args.join(" "), platform: capture.platform, status: captured.status, artifacts: captured.artifacts ?? null });
        if (captured.status !== "PASS") return stop(captured.status, captured.failures, next, `capturing ${capture.args.join(" ")} on ${capture.platform} returned ${captured.status}`);
      }
      last = "";
      continue;
    }
    // An escalation a choice settles: the panel chooses and its choice is applied, then the step
    // runs again with it as guidance, not as another try. The owner confirms it in the PR.
    const settled = outcome.status === "BLOCKED" ? (deps.settle?.(next, outcome) ?? null) : null;
    if (settled?.settled) {
      const option = settled.choice.options.find((o) => o.id === settled.choice.chosen)!;
      ran[ran.length - 1].choice = settled.choice.id;
      choices.push({ id: settled.choice.id, checkpoint: settled.choice.checkpoint, platform: settled.choice.platform, chosen: settled.choice.chosen, rule: settled.choice.rule, title: option.title, action: option.action, reason: settled.choice.escalation.reason });
      last = "";
      continue;
    }
    if (settled && !settled.settled) return stop("BLOCKED", [...settled.failures, ...outcome.failures], next, `${key}: the panel didn't settle the escalation`);
    // A FAIL is retried (the step stays missing); anything else but PASS needs someone else.
    if (outcome.status !== "PASS" && outcome.status !== "FAIL") {
      const owner = outcome.failures.some((f) => ["plan-review", "awaiting-owner"].includes(f.id));
      return stop(owner ? "BLOCKED" : outcome.status, owner ? [{ id: "awaiting-owner", message: `${key}: the owner's call` }, ...outcome.failures] : outcome.failures, next, `${key} returned ${outcome.status}`);
    }
  }
  return stop("BLOCKED", [{ id: "max-steps", message: `stopped after ${options.maxSteps} steps; run rn2native run again to continue` }], null, "max steps");
};

/**
 * `rn2native feature sync` when the feature's branch lacks main's head; null when it has no worktree yet
 * or is up to date. A sync that fails (a conflict) is returned, not thrown.
 */
const runGit = (args: string[], cwd: string) => runProcess("git", args, { cwd, timeoutMinutes: 2 });

const syncMain = (feature: string): { merged: boolean; head?: string; failure?: Failure } | null => {
  let root: string;
  try {
    root = featureRoot(feature);
  } catch {
    return null;
  }
  if (runGit(["merge-base", "--is-ancestor", "main", "HEAD"], root).status === 0) return null;
  try {
    const synced = sync([feature]);
    return { merged: Boolean(synced.data.merged), head: String(synced.data.head ?? "") };
  } catch (error) {
    if (error instanceof Stop) return { merged: false, failure: error.failure };
    throw error;
  }
};

/**
 * Cold-restarts the Android device `next` ran on: the RN reference device for a capture, else the
 * device its latest checkpoint run recorded. iOS simulators aren't restarted (`device prepare
 * --restart` is for emulators); their failures stop the run as before.
 */
const recoverDevice = (feature: string, next: Next): string | null => {
  if (next.platform !== "android") return null;
  const id = next.step === "reference" ? referenceDevice("android") : (latestRun(featureRoot(feature), feature, next.checkpoint ?? "", "android")?.device ?? null);
  if (!id) return null;
  try {
    return device(["prepare", "--platform", "android", "--device", id, "--restart"]).status === "PASS" ? id : null;
  } catch (error) {
    if (error instanceof Stop) return null;
    throw error;
  }
};

/** The host every role's model is reached through (.rn2native/agents.json: openrouter/...). */
const MODEL_HOST = "https://openrouter.ai/api/v1/models";
/** The host every gh call reaches (gh.ts). */
const GITHUB_HOST = "https://api.github.com";

export const runCommand = (args: string[]): Result => {
  const usage = "rn2native run <feature> [--platform ios|android|both] [--until plan|scaffold|tests|reference|port|pr] [--max-steps <n>] [--parallel] [--dry-run]";
  const { options, flags, positional } = parseArgs(args, ["platform", "until", "max-steps"], ["dry-run", "parallel", "lane", "ahead"]);
  const [feature] = positional;
  if (positional.length !== 1) throw new UsageError(usage);
  const until = (options.until ?? null) as StepName | null;
  if (until && !STEPS.includes(until)) throw new UsageError(usage);
  // --ahead (internal): the next feature's plan beside another feature's lanes (parallelRun).
  if (flags.has("ahead") && (until !== "plan" || flags.has("parallel") || flags.has("lane"))) throw new UsageError(`${usage}\n--ahead runs only --until plan`);
  const maxSteps = options["max-steps"] === undefined ? DEFAULT_MAX_STEPS : Number(options["max-steps"]);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new UsageError(usage);
  const platforms = platformArg(options.platform ?? "both", true);
  // Idle sleep stalls captures and emulators (2026-11-22); `-w` ends it with this process.
  if (process.platform === "darwin" && !flags.has("dry-run")) {
    const awake = spawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore", detached: true });
    awake.on("error", () => {});
    awake.unref();
  }
  // #115: a state reached through another, unported feature's screen can't pass the journey, so
  // stop before the plan, naming what to port first and the next feature that is reachable.
  const entry = readState(feature).facts.accepted ? null : reachability(ROOT, feature, platforms);
  if (entry?.blocked.length)
    return result(
      "run",
      "BLOCKED",
      blockedMessage(feature, entry.blocked).map((message) => ({ id: "entry-unported", message })),
      { feature, reason: "entry path crosses unported screens", entry },
    );
  // A feature not yet planned waits for another feature's unmerged shared code (shared-hold.ts).
  // A lane or an --ahead plan belongs to a run that already passed this.
  if (!flags.has("lane") && !flags.has("ahead") && !existsSync(join(featureRoot(feature), planPath(feature)))) {
    const pending = pendingShared(ROOT, feature);
    if (pending.length)
      return result("run", "BLOCKED", holdMessage(feature, pending).map((message) => ({ id: "shared-pending", message })), { feature, reason: "another feature's shared code isn't on main", pending });
  }
  // Main may hold what the run's gates read from the feature's checkout (#158's .rn2native/visual.json):
  // merge it in first, while no step runs. A failed sync is reported and the run goes on as before.
  // A lane leaves that to the parallel run that started it, which synced before the lanes split.
  const topLevel = !(flags.has("dry-run") || flags.has("lane") || flags.has("ahead"));
  // Before the feature's steps: last runs' Maestro debug output, and rn2native ci's worktree unless it holds
  // this feature's build (host.ts cleanBeforeFeature). Lanes and --ahead leave it to the run that started them.
  const cleanup = topLevel ? cleanBeforeFeature(feature) : null;
  const synced = topLevel ? syncMain(feature) : null;
  const extra = { ...(synced ? { sync: synced } : {}), ...(cleanup ? { cleanup } : {}) };
  if (flags.has("parallel") && !flags.has("dry-run") && platforms.length === 2) {
    const parallel = parallelRun(feature, { until, maxSteps });
    return result("run", parallel.status, parallel.failures, { ...parallel.data, ...extra });
  }
  const lane = flags.has("lane");
  const outcome = runLoop(feature, { platforms, until, maxSteps, dryRun: flags.has("dry-run"), lane, ahead: flags.has("ahead") }, liveDeps(feature, lane));
  return result("run", outcome.status, outcome.failures, { ...outcome.data, ...extra });
};

/**
 * In a lane of `rn2native run --parallel`: the Android lane's tests agent works beside the iOS lane's, which
 * writes the checkpoint's shared flow (tests.ts ownsShared), and defers its lock until that flow is
 * locked. Only that lock waits: for the iOS lane to lock the checkpoint's tests. Null when it can go.
 */
export const laneHold = (next: Next, facts: Facts, deferred: boolean): string | null => {
  if (!deferred || next.platform !== "android" || next.step !== "tests" || !next.checkpoint) return null;
  const cp = facts.checkpoints.find((c) => c.name === next.checkpoint);
  if (!cp || cp.repair || !cp.platforms.includes("ios")) return null;
  return facts.tested[`${next.checkpoint}/ios`] ? null : `the iOS lane to lock ${next.checkpoint}'s tests`;
};

const LANE_POLL_MS = 60_000;

/** Waits a minute for the other lane (RN2NATIVE_LANE_SIBLING, its pid); false once it has exited. */
const waitForLane = (): boolean => {
  const sibling = Number(process.env.RN2NATIVE_LANE_SIBLING);
  const alive = () => {
    try {
      return sibling > 0 && (process.kill(sibling, 0), true);
    } catch {
      return false;
    }
  };
  if (!alive()) return false;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LANE_POLL_MS);
  return true;
};

const deferredFor = (feature: string, next: Next) =>
  next.step === "tests" && !!next.checkpoint && !!next.platform && deferredLock(featureRoot(feature), feature, next.checkpoint, next.platform as Platform);

/** `rn2native tests lock` for the step's scope, as a result (its BLOCKED refusals included). */
const testsLockCommand = (feature: string, next: Next): Result => {
  try {
    return testsLock([feature, next.checkpoint!, next.platform!]);
  } catch (error) {
    if (error instanceof Stop) return result("tests lock", error.status, [error.failure]);
    throw error;
  }
};

/** `rn2native checkpoint commit` on the scope's latest run, for a worker that stopped after its full gate passed (RunDeps.commitPassed). */
const passedCommit = (feature: string, next: Next): Result | null => {
  if (!next.checkpoint || !next.platform) return null;
  const root = featureRoot(feature);
  // Never a repair commit: only a checkpoint the worker hadn't committed yet.
  if (isCommitted(root, feature, next.checkpoint, next.platform)) return null;
  const run = latestRun(root, feature, next.checkpoint, next.platform);
  if (!run) return null;
  try {
    return checkpointCommit([run.run_id]);
  } catch (error) {
    if (error instanceof Stop) return result("checkpoint commit", error.status, [error.failure]);
    throw error;
  }
};

/**
 * The feature to plan beside `current`'s lanes: the first in manifest order that isn't accepted on
 * both platforms, has no entry path through an unported screen (`current` counts as unported), and
 * hasn't been started (no worktree). Null when there's none.
 */
export const aheadFeature = (candidates: Array<{ feature: string; accepted: boolean; blocked: boolean }>, current: string, started: (feature: string) => boolean): string | null =>
  candidates.find((c) => c.feature !== current && !c.accepted && !c.blocked && !started(c.feature))?.feature ?? null;

const liveAheadFeature = (current: string): string | null => {
  try {
    const manifest = loadManifest(ROOT);
    const both = ["ios", "android"];
    const candidates = manifest.features.map((f) => ({
      feature: f.feature,
      accepted: both.every((p) => f.status?.[p] === "accepted"),
      blocked: both.some((p) => entryBlockers(ROOT, manifest, f.feature, p).length > 0),
    }));
    return aheadFeature(candidates, current, (feature) => existsSync(worktreePath(feature)));
  } catch {
    // Planning ahead is a head start, never a reason to stop the run.
    return null;
  }
};

type LaneOutcome = { status: Status; failures: Failure[]; data: Record<string, unknown> };

/**
 * `rn2native run --parallel`: the plan and the scaffold as usual, then an iOS and an Android lane at once
 * (`rn2native run --platform <p> --lane` each, one worktree, one device each), then the PR once both have
 * committed every checkpoint. The lanes' git commits take the repository's index lock (repolock.ts),
 * their lints and agent evidence keep to their platform (RN2NATIVE_LANE), and neither shuts down the other's
 * devices. The first lane to stop on something else than PASS is the run's outcome.
 */
const parallelRun = (feature: string, options: { until: StepName | null; maxSteps: number }): LaneOutcome => {
  const both: Array<"ios" | "android"> = ["ios", "android"];
  // --until plan or scaffold: nothing for the lanes to do.
  const headOnly = options.until !== null && STEPS.indexOf(options.until) <= STEPS.indexOf("scaffold");
  const head = runLoop(feature, { platforms: both, until: headOnly ? options.until : "scaffold", maxSteps: options.maxSteps, dryRun: false }, liveDeps(feature));
  if (head.status !== "PASS" || headOnly) return { ...head, data: { ...head.data, parallel: { head: head.data } } };
  const dir = join(ROOT, "evidence/.rn2native/lanes");
  mkdirSync(dir, { recursive: true });
  const out = (p: string) => join(dir, `${feature}-${p}.json`);
  const laneArgs = ["--max-steps", String(options.maxSteps), ...(options.until ? ["--until", options.until] : [])].join(" ");
  // The next feature's plan needs no device: it runs beside the lanes, so its plan (and its bug
  // decisions, for the owner's next batch) is ready when this feature's PR opens.
  const ahead = liveAheadFeature(feature);
  // One shell runs both lanes and reaps them (`wait`); the Android lane knows the iOS lane's pid.
  const script = [
    ...(ahead ? ['"$0" run "$4" --until plan --ahead > "$5" 2> "$5.log" &', "AHEAD=$!"] : []),
    `RN2NATIVE_LANE=ios "$0" run "$1" --platform ios --lane ${laneArgs} > "$2" 2> "$2.log" &`,
    "IOS=$!",
    `RN2NATIVE_LANE=android RN2NATIVE_LANE_SIBLING=$IOS "$0" run "$1" --platform android --lane ${laneArgs} > "$3" 2> "$3.log"`,
    "wait $IOS",
    ...(ahead ? ["wait $AHEAD"] : []),
  ].join("\n");
  const aheadOut = ahead ? join(dir, `${ahead}-ahead.json`) : "";
  spawnSync("sh", ["-c", script, tool("rn2native"), feature, out("ios"), out("android"), ahead ?? "", aheadOut], { stdio: "ignore", cwd: ROOT });
  const planned = ahead ? readAhead(ahead, aheadOut) : null;
  const lanes = Object.fromEntries(
    both.map((p) => {
      try {
        const lane = JSON.parse(readFileSync(out(p), "utf8")) as { status: Status; failures: Failure[]; data: Record<string, unknown> };
        return [p, lane];
      } catch {
        return [p, { status: "INFRA" as Status, failures: [{ id: "lane-failed", message: `the ${p} lane printed no result; see ${out(p)}.log` }], data: {} }];
      }
    }),
  ) as Record<"ios" | "android", LaneOutcome>;
  const stopped = both.find((p) => lanes[p].status !== "PASS");
  const summary = { head: head.data, ios: lanes.ios.data, android: lanes.android.data, ...(planned ? { ahead: planned } : {}) };
  if (stopped) return { status: lanes[stopped].status, failures: lanes[stopped].failures.map((f) => ({ ...f, message: `${stopped} lane: ${f.message}` })), data: { feature, reason: `the ${stopped} lane stopped`, parallel: summary } };
  // Both lanes committed every checkpoint: the PR, as a sequential run would open it.
  const tail = runLoop(feature, { platforms: both, until: options.until, maxSteps: options.maxSteps, dryRun: false }, liveDeps(feature));
  return { ...tail, data: { ...tail.data, parallel: { ...summary, tail: tail.data } } };
};

/** The plan-ahead run's outcome: the feature, its status and the bug decisions its plan proposes. */
const readAhead = (feature: string, path: string): { feature: string; status: Status; failures: Failure[]; pending_decisions: unknown[] } => {
  try {
    const out = JSON.parse(readFileSync(path, "utf8")) as { status: Status; failures: Failure[]; data?: { pending_decisions?: unknown[] } };
    return { feature, status: out.status, failures: out.failures, pending_decisions: out.data?.pending_decisions ?? [] };
  } catch {
    return { feature, status: "INFRA", failures: [{ id: "ahead-failed", message: `planning ${feature} ahead printed no result; see ${path}.log` }], pending_decisions: [] };
  }
};

/** The run's dependencies on the machine: agents, captures, devices, the network. */
const liveDeps = (feature: string, lane = false): RunDeps => ({
  facts: () => readThroughDrops(() => readState(feature).facts, () => waitUntilReady(GITHUB_HOST)),
  // A port or tests step works from the panel's choices on its checkpoint (panel.ts guidanceFor).
  agent: (next) => {
    const guided = (next.step === "port" || next.step === "tests") && next.checkpoint && next.platform;
    const guidance = guided ? guidanceFor(readChoices(featureRoot(feature), feature), next.checkpoint!, next.platform!) : "";
    return agentRun(["--skill", next.skill!, "--prompt", `${next.input!}${guidance}`]);
  },
  settle: (next, outcome) => {
    const root = featureRoot(feature);
    const escalation = escalationOf(root, outcome);
    if (!escalation || !PANEL_REASONS.includes(escalation.reason)) return null;
    return settle(root, feature, { ...escalation, step: next.step === "tests" ? "tests" : "port" }, panelDeps(root, feature));
  },
  prOpen: (runId) => pr(["open", runId]),
  commitPassed: (next) => passedCommit(feature, next),
  capture: (captureArgs, platform) => captureReference(captureArgs, platform),
  recover: (next) => recoverDevice(feature, next),
  // Only unlocked time counts: a locked or sleeping Mac pauses the run (host.ts).
  waitForNetwork: () => waitUntilReady(MODEL_HOST),
  waitRateLimit,
  waitUntilReady: () => waitUntilReady(MODEL_HOST),
  freeDisk: () => {
    freeDisk();
  },
  screenless: (next) => (next.checkpoint && next.platform ? screenlessCaptures(featureRoot(feature), feature, next.checkpoint, next.platform) : []),
  idle: (platform) => {
    try {
      return shutdownPlatform(platform);
    } catch (error) {
      // A platform whose tools are missing or failing has nothing to free; the step reports it.
      if (error instanceof Stop) return [];
      throw error;
    }
  },
  ...(lane
    ? {
        holdFor: (next: Next, facts: Facts) => laneHold(next, facts, deferredFor(feature, next)),
        waitForLane,
        deferredLock: (next: Next) => deferredFor(feature, next),
        lockTests: (next: Next) => testsLockCommand(feature, next),
      }
    : {}),
});
