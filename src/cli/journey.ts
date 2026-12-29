// The journey gate (tooling-contract.md §3): builds and installs the native E2E app on the scope's
// device, runs the checkpoint's flow (and, at the feature's last checkpoint, the manifest flows it
// completes) with rn2native parity, and compares each run against the cached RN capture of the
// same flow in evidence/rn-reference/ (state, trace and persisted-state diffs).
//
// RN captures of the 17 shared journeys come from `rn2native parity null-test` (#3). Checkpoint
// flows are new, so their captures come from `rn2native reference capture` on a device with the RN E2E
// build (reference.ts); without one the gate is BLOCKED `reference-uncaptured`.
// The runner is the running rn2native's copy (trusted tooling), not the worktree's.
//
// Before the feature's last checkpoint only the route and requests are compared (`route-trace`):
// RN's screen does all its work on mount, so state that later checkpoints port can't match yet.
// The last checkpoint, and the manifest flows it completes, compare everything.
// Each flow (the checkpoint's own and the manifest flows) starts signed in afresh (`--sign-in`), as its RN capture did, unless it
// starts with its app data cleared (a signed-out state: startsSignedOut).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type CompareScope, compareRuns } from "../parity/run.ts";
import { accountEnv, accountSecrets, scrubDir } from "./account.ts";
import { build, install } from "./app.ts";
import { boot, checkLock, ensureOnline, platformOf, readInstalled, toolId } from "./device.ts";
import { startsSignedOut } from "./flow.ts";
import type { GateOutcome, GateScope } from "./gate.ts";
import { type Manifest, loadManifest } from "./manifest.ts";
import { checkpointsOf, dedupedOperations, differingStatePaths, emptyAbsentVariables } from "./plan.ts";
import type { Failure, Status } from "./result.ts";
import { flowPath } from "./tests.ts";
import { ROOT, run } from "./util.ts";
import { mainRoot } from "./worktree.ts";
import { tool } from "../home.ts";

/** Where the RN capture of a flow lives (in the main checkout; evidence/ is git-ignored). */
export const referenceDir = (root: string, platform: string, flow: { checkpoint?: string; feature?: string; id: string }) =>
  flow.checkpoint
    ? join(mainRoot(root), "evidence/rn-reference", platform, "checkpoints", flow.feature!, flow.checkpoint)
    : join(mainRoot(root), "evidence/rn-reference", platform, flow.id);

export type JourneyFlow = { id: string; flow: string; reference: string; scope: CompareScope; signIn: boolean };

/**
 * Manifest flows this feature completes on `platform`: flows of `kinds` that require it, and whose
 * other required features are accepted on that platform.
 */
export const completedFlows = (manifest: Manifest, feature: string, platform: string, kinds = ["maestro"]) => {
  const accepted = new Set(manifest.features.filter((f) => f.status?.[platform] === "accepted").map((f) => f.feature));
  return manifest.flows.filter((flow) => {
    const requires = (flow.requires ?? []).map((r) => r.split("/")[0]);
    return kinds.includes(flow.kind) && requires.includes(feature) && requires.every((r) => r === feature || accepted.has(r));
  });
};

/**
 * Screens other features own (manifest `screens`) that aren't `accepted` on `platform`. A flow that
 * leaves the feature for one of them (open-flow's tap to Onboarding) captures RN after that screen's
 * mount work, which native can't do until its feature is ported.
 */
export const unportedScreens = (manifest: Manifest, feature: string, platform: string): string[] => {
  const own = new Set(manifest.features.find((f) => f.feature === feature)?.screens ?? []);
  return manifest.features
    .filter((f) => f.feature !== feature && f.status?.[platform] !== "accepted")
    .flatMap((f) => f.screens ?? [])
    .filter((screen) => !own.has(screen));
};

/** The flows the journey gate runs for a scope, each with its RN capture. */
export const journeyFlows = (scope: Pick<GateScope, "root" | "feature" | "checkpoint" | "platform">): JourneyFlow[] => {
  const flows: JourneyFlow[] = [];
  const own = flowPath(scope.feature, scope.checkpoint);
  const last = checkpointsOf(scope.root, scope.feature).map((cp) => cp.name).at(-1) === scope.checkpoint;
  if (existsSync(join(scope.root, own)))
    flows.push({
      id: `${scope.feature}/${scope.checkpoint}`,
      flow: join(scope.root, own),
      reference: referenceDir(scope.root, scope.platform, { id: own, feature: scope.feature, checkpoint: scope.checkpoint }),
      scope: last ? "full" : "route-trace",
      signIn: !startsSignedOut(readFileSync(join(scope.root, own), "utf8")),
    });
  if (last)
    for (const flow of completedFlows(loadManifest(scope.root), scope.feature, scope.platform))
      flows.push({
        id: flow.id,
        flow: flow.id,
        reference: referenceDir(scope.root, scope.platform, { id: flow.id }),
        scope: "full",
        // Signed in afresh, as `rn2native reference capture` captured it, unless it starts signed out.
        signIn: !startsSignedOut(readFileSync(join(scope.root, "shared/e2e/flows", `${flow.id}.yaml`), "utf8")),
      });
  // null-test captures keep two runs; the first is the reference.
  return flows.map((f) => (existsSync(join(f.reference, "a", "run.json")) ? { ...f, reference: join(f.reference, "a") } : f));
};

const JOURNEY_MINUTES = 180;

type ParityResult = { status: Status; failures: Failure[] };

const parityRun = (root: string, flow: string, device: string, out: string, mocks: string[], signIn: boolean): ParityResult => {
  const step = run(tool("parity-run"), ["run", flow, "--device", `${platformOf(device)}:${toolId(device)}`, "--out", out, ...mocks, ...(signIn ? ["--sign-in"] : [])], {
    cwd: root,
    env: { ...process.env, ...accountEnv() },
    timeoutMinutes: JOURNEY_MINUTES,
  });
  scrubDir(out, accountSecrets());
  try {
    return JSON.parse(step.stdout) as ParityResult;
  } catch {
    return { status: "INFRA", failures: [{ id: "driver-failed", message: step.timedOut ? `${flow} ran past ${JOURNEY_MINUTES} minutes` : `rn2native parity printed no result: ${step.stderr.trim().split("\n").pop() ?? ""}` }] };
  }
};

export const journeyGate = (scope: GateScope): GateOutcome => {
  const flows = journeyFlows(scope);
  if (!flows.length) return { status: "PASS", failures: [], data: { journey: { flows: [], note: "no checkpoint flow and no completed manifest flow" } } };
  const missing = flows.filter((f) => !existsSync(join(f.reference, "run.json")));
  if (missing.length)
    return {
      status: "BLOCKED",
      failures: missing.map((f) => ({
        id: "reference-uncaptured",
        message: `no RN capture of ${f.id} on ${scope.platform} at ${f.reference}: capture it with rn2native reference capture ${f.id.includes("/") ? f.id.replace("/", " ") : f.id} --device <the RN reference device> (rn2native run does it)`,
      })),
    };

  const device = scope.run.device;
  checkLock(device);
  // The run's device may have shut down since checkpoint start; installing on it would fail.
  boot(device);
  const network = ensureOnline(device);
  if (!network.ok) return { status: "INFRA", failures: [{ id: "device-offline", message: network.message ?? `${device} is offline` }] };
  // Build the native E2E app from the feature's worktree (the gate may run from the main checkout,
  // as rn2native run's agents do) and install it; over-top keeps the session when rn2native put it there.
  const built = build(["--platform", scope.platform, "--app", "native", "--variant", "e2e"], scope.root);
  if (built.status !== "PASS") return { status: built.status, failures: built.failures };
  const transition = readInstalled(device)?.app === "native" ? "over-top" : "fresh";
  const installed = install(["--device", device, "--app", "native", "--transition", transition]);
  if (installed.status !== "PASS") return { status: installed.status, failures: installed.failures };

  const failures: Failure[] = [];
  const runs: Record<string, string> = {};
  // Approved fix decisions' `dedupes`: operations RN repeats that native sends once.
  const once = dedupedOperations(scope.root, scope.feature);
  // And their `empty-is-absent`: variables native sends as "" where RN leaves them out.
  const emptyAbsent = emptyAbsentVariables(scope.root, scope.feature);
  // And their `differs`: probe state paths the fix changes from RN's.
  const differs = differingStatePaths(scope.root, scope.feature);
  // Screens a flow can end on that other features haven't ported here: compared by route and requests.
  const unported = unportedScreens(loadManifest(scope.root), scope.feature, scope.platform);
  for (const flow of flows) {
    const out = join(scope.dir, "journey", flow.id.replace(/[^\w.-]+/g, "_"));
    runs[flow.id] = out;
    // Replay the reference run's mocks (clock, access, backup) so both start from the same seed.
    const mocks: string[] = JSON.parse(readFileSync(join(flow.reference, "run.json"), "utf8")).mocks ?? [];
    const outcome = parityRun(scope.root, flow.flow, device, join(scope.root, out), mocks, flow.signIn);
    if (outcome.status === "INFRA" || outcome.status === "BLOCKED" || outcome.status === "INVALID")
      return { status: outcome.status, failures: outcome.failures.map((f) => ({ ...f, message: `${flow.id}: ${f.message}` })), data: { journey: { runs } } };
    if (outcome.status === "FAIL") {
      failures.push(...outcome.failures.map((f) => ({ ...f, id: "flow-failed", message: `${flow.id}: ${f.message}`, artifact: out })));
      continue;
    }
    failures.push(...compareRuns(flow.reference, join(scope.root, out), flow.scope, once, emptyAbsent, unported, differs).map((f) => ({ ...f, message: `${flow.id}: ${f.message}`, artifact: out })));
  }
  return { status: failures.length ? "FAIL" : "PASS", failures, data: { journey: { flows: flows.map((f) => f.id), compared: Object.fromEntries(flows.map((f) => [f.id, f.scope])), unported, runs, device } } };
};
