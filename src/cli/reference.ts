// rn2native reference capture <feature> <checkpoint> | <flow> --device <id> [--access …] [--backup empty] [--clock <iso>] [--replace]
//
// Captures the RN reference for a checkpoint flow (shared/e2e/checkpoints/<feature>/<checkpoint>.yaml),
// or for a manifest flow (shared/e2e/flows/<flow>.yaml) that a feature's last checkpoint completes,
// on a device that holds the RN E2E app (rn2native app build --app rn; rn2native run installs it): `rn2native parity null-test`, so the flow must
// run the same twice on RN before native is judged against it. The capture goes to the main
// checkout's evidence/rn-reference/<platform>/checkpoints/<feature>/<checkpoint>/{a,b} or
// evidence/rn-reference/<platform>/<flow>/{a,b}, where the journey gate reads it. Run by the owner: it needs the RN reference device (TOOLING_CONTRACT §2).
// Each run signs the test account in afresh first (`--sign-in`; not for a flow that starts with its
// app data cleared, startsSignedOut), as the journey gate's native run
// does, so the capture doesn't depend on what earlier sessions left on the device.
// A passing capture records the flow's sha256 in `flow.sha256`: a capture of an older flow isn't
// the reference (status.ts). `rn2native tests check` captures a new flow before it's locked (`unlocked`),
// so a flow RN can't pass is fixed by the tests worker, not found after the lock.
// A checkpoint's capture seeds the access level of the manifest state its plan puts under it
// (`access: noPurchase`) unless `--access` names one, so the automatic captures (`tests check`,
// `rn2native run`) start from the state the flow asserts; the journey gate replays the capture's mocks.

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { accountEnv, accountSecrets, scrubDir } from "./account.ts";
import { isInstalled } from "./app.ts";
import { checkLock, platformOf, readInstalled, toolId } from "./device.ts";
import { DEFAULT_CLOCK, startsSignedOut } from "./flow.ts";
import { referenceDir } from "./journey.ts";
import { fileHash, readLock } from "./lock.ts";
import { type Manifest, accessArg, findFeature, liveStates, loadManifest } from "./manifest.ts";
import { parsePlan } from "./plan.ts";
import { planPath } from "./lock.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { flowPath } from "./tests.ts";
import { ROOT, parseArgs, run, stamp } from "./util.ts";
import { featureRoot } from "./worktree.ts";
import { tool } from "../home.ts";

const CAPTURE_MINUTES = 240;

const USAGE = "rn2native reference capture <feature> <checkpoint> | <flow> --device <id> [--access <level|json>] [--backup empty] [--clock <iso>] [--replace]";

type Target = { root: string; flow: string; out: string };

/** A checkpoint flow, captured from the feature's worktree once its tests are locked. */
const checkpointTarget = (feature: string, checkpoint: string, platform: string, unlocked = false): Target => {
  const root = featureRoot(feature);
  const flow = flowPath(feature, checkpoint);
  if (!existsSync(join(root, flow))) throw new Stop("BLOCKED", { id: "unknown-flow", message: `${flow} doesn't exist in the feature's worktree` });
  // The flow is captured once it's final: locked with the checkpoint's tests.
  if (!unlocked && !Object.values(readLock(root, feature).tests).some((t) => t.flow === flow))
    throw new Stop("BLOCKED", { id: "flow-unlocked", message: `${flow} isn't locked yet: capture it after rn2native tests lock` });
  return { root, flow: join(root, flow), out: referenceDir(root, platform, { id: flow, feature, checkpoint }) };
};

/** A manifest flow (shared/e2e/flows/<id>.yaml), which the journey gate runs at a feature's last checkpoint. */
const manifestTarget = (id: string, platform: string): Target => {
  const known = loadManifest(ROOT).flows.find((f) => f.id === id && f.kind === "maestro");
  if (!known || !existsSync(join(ROOT, "shared/e2e/flows", `${id}.yaml`)))
    throw new Stop("BLOCKED", { id: "unknown-flow", message: `${id} isn't a Maestro flow in the manifest with shared/e2e/flows/${id}.yaml; a checkpoint flow takes <feature> <checkpoint>` });
  return { root: ROOT, flow: join(ROOT, "shared/e2e/flows", `${id}.yaml`), out: referenceDir(ROOT, platform, { id }) };
};

/** The file beside a capture holding the sha256 of the flow it ran. */
export const FLOW_HASH = "flow.sha256";

/**
 * Whether `dir` holds a capture of the flow as it is now. A capture from before hashes were kept
 * counts, unless `strict` (tests check, deciding whether a new flow ran on RN).
 */
export const capturedCurrent = (dir: string, flowFile: string, strict = false): boolean => {
  if (!existsSync(join(dir, "run.json")) && !existsSync(join(dir, "a", "run.json"))) return false;
  const recorded = join(dir, FLOW_HASH);
  if (!existsSync(recorded)) return !strict;
  return !existsSync(flowFile) || readFileSync(recorded, "utf8").trim() === fileHash(flowFile);
};

/**
 * The access a checkpoint's capture seeds: that of the manifest states its plan puts under it
 * (`- state:` lines) as `--access` takes it (a level, or a map of access fields as JSON), or undefined
 * when none has one. States with different access can't share a capture.
 */
export const checkpointAccess = (planText: string, manifest: Manifest, feature: string, checkpoint: string): string | undefined => {
  const ids = parsePlan(planText).checkpoints.find((cp) => cp.name === checkpoint)?.lines.flatMap((line) => (line.kind === "state" ? [line.state] : [])) ?? [];
  const levels = [...new Set(liveStates(manifest, findFeature(manifest, feature)).flatMap((state) => (ids.includes(state.id) && state.access ? [accessArg(state.access)!] : [])))];
  if (levels.length > 1) throw new Stop("BLOCKED", { id: "access-ambiguous", message: `${feature}/${checkpoint}'s states have different access (${levels.join(", ")}): pass --access` });
  return levels[0];
};

const capture = (args: string[], unlocked = false): Result => {
  const { options, flags, positional } = parseArgs(args, ["device", "access", "backup", "clock"], ["replace"]);
  if (![1, 2].includes(positional.length) || !options.device) throw new UsageError(USAGE);
  if (options.clock && Number.isNaN(Date.parse(options.clock))) throw new UsageError("--clock must be an ISO date-time");
  const id = options.device;
  const platform = platformOf(id);
  const [feature, checkpoint] = positional.length === 2 ? positional : [null, null];
  const { root, flow, out } = feature && checkpoint ? checkpointTarget(feature, checkpoint, platform, unlocked) : manifestTarget(positional[0], platform);
  checkLock(id);
  if (readInstalled(id)?.app === "native") throw new Stop("BLOCKED", { id: "app-mismatch", message: `${id} has the native app (rn2native installed it); capture on the device with the RN E2E build` });
  if (!isInstalled(platform, toolId(id))) throw new Stop("BLOCKED", { id: "app-unbuilt", message: `${id} has no app with the bundle id: install the RN E2E reference build by hand` });
  if (existsSync(out)) {
    if (!flags.has("replace")) throw new Stop("BLOCKED", { id: "reference-exists", message: `${out} exists; pass --replace to capture it again` });
    rmSync(out, { recursive: true, force: true });
  }
  const planFile = feature && checkpoint ? join(root, planPath(feature)) : null;
  const access = options.access ?? (feature && checkpoint && planFile && existsSync(planFile) ? checkpointAccess(readFileSync(planFile, "utf8"), loadManifest(root), feature, checkpoint) : undefined);
  const mocks = ["--clock", options.clock ?? DEFAULT_CLOCK, ...(access ? ["--access", access] : []), ...(options.backup ? ["--backup", options.backup] : [])];
  const signIn = startsSignedOut(readFileSync(flow, "utf8")) ? [] : ["--sign-in"];
  const step = run(tool("parity-run"), ["null-test", flow, "--device", `${platform}:${toolId(id)}`, "--out", out, ...mocks, ...signIn], {
    cwd: root,
    env: { ...process.env, ...accountEnv() },
    timeoutMinutes: CAPTURE_MINUTES,
  });
  scrubDir(out, accountSecrets());
  let parsed: Result | null = null;
  try {
    parsed = JSON.parse(step.stdout);
  } catch {
    parsed = null;
  }
  if (!parsed) throw new Stop("INFRA", { id: "driver-failed", message: step.timedOut ? `the capture ran past ${CAPTURE_MINUTES} minutes` : `rn2native parity printed no result: ${step.stderr.trim().split("\n").pop() ?? ""}` });
  // A capture that didn't pass its own null test isn't a reference; it's kept aside for its logs.
  const kept = parsed.status === "PASS" ? out : `${out}-failed-${stamp()}`;
  if (kept !== out && existsSync(out)) renameSync(out, kept);
  if (kept === out && existsSync(out)) writeFileSync(join(out, FLOW_HASH), `${fileHash(flow)}\n`);
  return result("reference capture", parsed.status, parsed.failures, { feature, checkpoint, flow: feature ? null : positional[0], platform, device: id, reference: parsed.status === "PASS" ? out : null, mocks }, { artifacts: kept });
};

export const reference = (args: string[], options: { unlocked?: boolean } = {}): Result => {
  const [sub, ...rest] = args;
  if (sub === "capture") return capture(rest, options.unlocked);
  throw new UsageError(USAGE);
};
