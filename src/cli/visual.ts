// The visual gate and `rn2native visual run <feature> <checkpoint> <ios|android>` (tooling-contract.md §5).
//
// For each capture point the journey gate ran, the native screen is paired with the RN reference's
// screen of the same point (`screen.png`, written by the parity runner, src/parity/screen.ts):
//
//   1. the states must match (route), or the pair is `state-mismatch`;
//   2. the two screens must be the same size (native run on the RN reference's screen size) and
//      neither blank (ImageMagick);
//   3. the status bar and every element that held an account secret are blacked out;
//   4. side-by-side and heatmap images are written, with the normalized RMSE distance;
//   5. the pair and the checkpoint's scope go to the `vision` role (the port-vision skill), whose
//      rn2native-vision/1 JSON is validated, with one retry;
//   6. the verdict policy: blocker and major differences fail, minor ones are noted, allowed
//      platform deviations are ignored.
//
// Pixel distance never decides RN against native. While `.rn2native/visual.json` has `blocking: false`
// (the owner's call, 2026-11-23, until its false-alarm rate is known), every difference is noted in
// the summary and the PR body and the gate passes.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { agentRun, loadAgents, modelLabel } from "./agent.ts";
import { type GateOutcome, type GateScope, latestRun } from "./gate.ts";
import { journeyFlows } from "./journey.ts";
import { checkpointsOf } from "./plan.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import type { Noted } from "./review.ts";
import { toParityState } from "../parity/compare.ts";
import type { Mask } from "../parity/screen.ts";
import { ROOT, parseArgs, run, writeArtifact } from "./util.ts";
import { featureRoot, mainRoot } from "./worktree.ts";
import { configFile } from "../home.ts";

type VisualConfig = {
  schema: "rn2native-visual/1";
  blocking: boolean;
  mask: Record<string, { top: number; bottom: number }>;
  blank_stddev: number;
  allowlist: string[];
};

export const loadVisualConfig = (root = ROOT): VisualConfig => JSON.parse(readFileSync(configFile("visual.json", root), "utf8"));

export type Difference = {
  region: string;
  bbox_pct: [number, number, number, number];
  severity: "blocker" | "major" | "minor" | "allowed-platform-deviation";
  description: string;
  fixable: boolean;
};

export type Verdict = { verdict: "PASS" | "FAIL" | "INVALID"; differences: Difference[] };

const SEVERITIES = new Set(["blocker", "major", "minor", "allowed-platform-deviation"]);

/** The reviewer's JSON: the first `{…}` block that parses, or null. */
export const extractVerdict = (output: string): unknown => {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
};

/** Checks an rn2native-vision/1 answer; `errors` is empty when it holds. */
export const validateVerdict = (value: unknown): { verdict: Verdict | null; errors: string[] } => {
  const errors: string[] = [];
  const v = value as Partial<Verdict> | null;
  if (!v || typeof v !== "object") return { verdict: null, errors: ["the answer holds no JSON object"] };
  if (!["PASS", "FAIL", "INVALID"].includes(v.verdict as string)) errors.push("verdict must be PASS, FAIL or INVALID");
  if (!Array.isArray(v.differences)) errors.push("differences must be an array");
  else
    v.differences.forEach((d, i) => {
      if (typeof d?.region !== "string" || !d.region) errors.push(`differences[${i}].region must be a string`);
      if (!Array.isArray(d?.bbox_pct) || d.bbox_pct.length !== 4 || d.bbox_pct.some((n) => typeof n !== "number" || n < 0 || n > 1))
        errors.push(`differences[${i}].bbox_pct must be four fractions from 0 to 1`);
      if (!SEVERITIES.has(d?.severity as string)) errors.push(`differences[${i}].severity must be blocker, major, minor or allowed-platform-deviation`);
      if (typeof d?.description !== "string" || !d.description) errors.push(`differences[${i}].description must be a string`);
      if (typeof d?.fixable !== "boolean") errors.push(`differences[${i}].fixable must be true or false`);
    });
  return errors.length ? { verdict: null, errors } : { verdict: v as Verdict, errors };
};

/** The verdict policy: blocker and major differences fail; minor ones are noted; allowed deviations don't count. */
export const triageVerdict = (verdict: Verdict): { failing: Difference[]; noted: Difference[] } => ({
  failing: verdict.differences.filter((d) => d.severity === "blocker" || d.severity === "major"),
  noted: verdict.differences.filter((d) => d.severity === "minor"),
});

export const magick = (args: string[]) => run("magick", args, { timeoutMinutes: 2 });

/**
 * Why two screenshots can't be compared, or null: a screen of another size lays the same layout out
 * differently (a 402pt iPhone wraps a line a 440pt one doesn't), so scaling one onto the other shows
 * differences the code doesn't have. Native must run on the RN reference's screen size.
 */
export const deviceMismatch = (ref: [number, number], cand: [number, number]): string | null =>
  ref[0] === cand[0] && ref[1] === cand[1]
    ? null
    : `native's screen is ${cand[0]}x${cand[1]}, the RN reference's ${ref[0]}x${ref[1]}: run the checkpoint on a device of the reference's model (rn2native device list puts it first)`;

export const size = (path: string): [number, number] | null => {
  const out = magick(["identify", "-format", "%w %h", path]);
  const [w, h] = out.stdout.trim().split(" ").map(Number);
  return out.status === 0 && w && h ? [w, h] : null;
};

const stddev = (path: string): number => Number(magick([path, "-colorspace", "Gray", "-format", "%[fx:standard_deviation]", "info:"]).stdout.trim());

/** The draw commands that black out the status bar, the bottom band and the secret-bearing boxes. */
export const maskDraws = (width: number, height: number, band: { top: number; bottom: number }, mask: Mask): string[] => {
  const draws: string[] = [];
  if (band.top > 0) draws.push(`rectangle 0,0 ${width},${Math.round(height * band.top)}`);
  if (band.bottom > 0) draws.push(`rectangle 0,${Math.round(height * (1 - band.bottom))} ${width},${height}`);
  const [rw, rh] = mask.root;
  if (rw > 0 && rh > 0) {
    const sx = width / rw;
    const sy = height / rh;
    for (const [x1, y1, x2, y2] of mask.boxes)
      draws.push(`rectangle ${Math.floor(x1 * sx)},${Math.floor(y1 * sy)} ${Math.ceil(x2 * sx)},${Math.ceil(y2 * sy)}`);
  }
  return draws;
};

type Pair = { flow: string; point: string; reference: string; candidate: string };

/** The capture points the journey ran this gate cycle that have a screen on both sides. */
const pairs = (scope: GateScope): { pairs: Pair[]; unpaired: string[] } => {
  const found: Pair[] = [];
  const unpaired: string[] = [];
  for (const flow of journeyFlows(scope)) {
    const out = join(scope.root, scope.dir, "journey", flow.id.replace(/[^\w.-]+/g, "_"));
    if (!existsSync(out)) continue;
    for (const point of readdirSync(out).filter((name) => /^\d\d-/.test(name) && existsSync(join(out, name, "state.json"))).sort()) {
      const candidate = join(out, point);
      const reference = join(flow.reference, point);
      if (existsSync(join(candidate, "screen.png")) && existsSync(join(reference, "screen.png"))) found.push({ flow: flow.id, point, reference, candidate });
      else unpaired.push(`${flow.id} ${point}`);
    }
  }
  return { pairs: found, unpaired };
};

export const readMask = (dir: string): Mask | null => (existsSync(join(dir, "mask.json")) ? (JSON.parse(readFileSync(join(dir, "mask.json"), "utf8")) as Mask) : null);

/** The route as the journey compares it: RN records its navigation tree, native the screen name. */
export const route = (dir: string): unknown => {
  const value = toParityState(JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))).route ?? null;
  // A navigation route recorded whole ({ current, path, ... }, as an RN probe may) is its current screen.
  return value && typeof value === "object" && "current" in value ? (value as { current: unknown }).current : value;
};

type PairResult = {
  flow: string;
  point: string;
  status: "PASS" | "FAIL" | "INVALID" | "BLOCKED";
  reason?: string;
  /** What the reason means for this pair (device-mismatch: the two sizes). */
  detail?: string;
  distance?: number;
  verdict?: Verdict;
  artifacts?: Record<string, string>;
  /** The verdict came from an earlier review of the identical pair. */
  cached?: boolean;
};

/** ImageMagick's signature of an image's pixels: unlike the file's bytes, free of the timestamps it writes. */
const pixels = (path: string): string => {
  const out = magick(["identify", "-format", "%#", path]);
  return out.status === 0 ? out.stdout.trim() : "";
};

const visionModel = (): string => modelLabel(loadAgents(), "vision");

/** The cache key of one review: both images' pixels, the prompt and the model; empty when a signature is missing. */
export const verdictKey = (signatures: string[], prompt: string, model: string): string =>
  signatures.some((s) => !s) ? "" : createHash("sha256").update(JSON.stringify([signatures, prompt, model])).digest("hex");

/** The checkpoint's scope for the reviewer: its plan lines, the regions this checkpoint built. */
const scopeText = (scope: GateScope): string => {
  const cp = checkpointsOf(scope.root, scope.feature).find((c) => c.name === scope.checkpoint);
  const lines = (cp?.lines ?? []).flatMap((l) =>
    l.kind === "behavior" || l.kind === "edge" ? [`- ${l.kind}: ${l.text}`] : l.kind === "state" ? [`- manifest state: ${l.state}`] : [],
  );
  return lines.join("\n") || "- the whole screen";
};

const judgePair = (scope: GateScope, pair: Pair, config: VisualConfig): PairResult => {
  const base = { flow: pair.flow, point: pair.point };
  const dir = join(scope.dir, "visual", pair.flow.replace(/[^\w.-]+/g, "_"), pair.point);
  const at = (name: string) => join(scope.root, dir, name);
  writeArtifact(at(".keep"), "");

  // 1. The same state on both sides, or the pair says nothing about the screen.
  if (JSON.stringify(route(pair.reference)) !== JSON.stringify(route(pair.candidate))) return { ...base, status: "INVALID", reason: "state-mismatch" };

  // 2. Explicit sizes and blank frames.
  const ref = join(pair.reference, "screen.png");
  const cand = join(pair.candidate, "screen.png");
  const [refSize, candSize] = [size(ref), size(cand)];
  if (!refSize || !candSize) return { ...base, status: "INVALID", reason: "capture-size" };
  const mismatch = deviceMismatch(refSize, candSize);
  if (mismatch) return { ...base, status: "INVALID", reason: "device-mismatch", detail: mismatch };
  if (stddev(ref) < config.blank_stddev || stddev(cand) < config.blank_stddev) return { ...base, status: "INVALID", reason: "blank-frame" };

  // 3. Masks: the status bar on both, and what held an account secret. Without a hierarchy read
  // the frame can't be cleared, so it isn't sent.
  const [refMask, candMask] = [readMask(pair.reference), readMask(pair.candidate)];
  if (!refMask?.hierarchy || !candMask?.hierarchy) return { ...base, status: "BLOCKED", reason: "redaction" };
  const band = config.mask[scope.platform] ?? { top: 0, bottom: 0 };
  const masked = (from: string, mask: Mask, to: string, own: [number, number]) => {
    const draws = maskDraws(own[0], own[1], band, mask).flatMap((d) => ["-draw", d]);
    magick([from, "-fill", "black", ...draws, to]);
  };
  masked(ref, refMask, at("reference.png"), refSize);
  masked(cand, candMask, at("candidate.png"), candSize);

  // 4. Side by side, heatmap and the normalized distance. `compare` exits 1 when the images
  // differ; only 2 or more is a tool failure.
  magick([at("reference.png"), at("candidate.png"), "+append", at("side-by-side.png")]);
  const compared = run("magick", ["compare", "-metric", "RMSE", at("reference.png"), at("candidate.png"), at("heatmap.png")], { timeoutMinutes: 2 });
  const distance = Number(`${compared.stdout}${compared.stderr}`.match(/\(([\d.e-]+)\)/)?.[1] ?? NaN);
  const artifacts = { side_by_side: join(dir, "side-by-side.png"), heatmap: join(dir, "heatmap.png") };

  // 5. The vision reviewer.
  const prompt = visionPrompt(scope.platform, `${pair.point} of ${pair.flow}`, scopeText(scope), config.allowlist);
  const asked = askVision(scope.root, at, prompt, { cache: true });
  if ("reason" in asked) return { ...base, status: asked.status, reason: asked.reason, distance, artifacts };
  writeArtifact(at("visual.json"), JSON.stringify(asked.verdict, null, 2));
  const extra = { distance, verdict: asked.verdict, artifacts, ...(asked.cached ? { cached: true } : {}) };
  if (asked.verdict.verdict === "INVALID") return { ...base, status: "INVALID", reason: "state-mismatch", ...extra };
  return { ...base, status: triageVerdict(asked.verdict).failing.length ? "FAIL" : "PASS", ...extra };
};

/** The reviewer's question for one pair: what it shows, the scope and the allowed deviations. */
export const visionPrompt = (platform: string, point: string, scope: string, allowlist: string[]): string =>
  [
    `Compare the two screenshots attached: first the reference (RN), then the candidate (native ${platform}).`,
    `Capture point: ${point}.`,
    "",
    "The checkpoint's scope (what it built):",
    scope,
    "",
    "Allowed platform deviations:",
    ...allowlist.map((a) => `- ${a}`),
  ].join("\n");

export type Asked = { verdict: Verdict; cached: boolean } | { status: "INVALID" | "BLOCKED"; reason: string };

/**
 * Asks the vision role about `reference.png` and `candidate.png` (paths from `at`), validating its
 * rn2native-vision/1 answer with one retry. With `cache`, an identical pair (same pixels, prompt and model)
 * reuses an earlier verdict, as a repair cycle reruns the journey on screens it didn't change.
 */
export const askVision = (root: string, at: (name: string) => string, prompt: string, options: { cache: boolean }): Asked => {
  const key = options.cache ? verdictKey([pixels(at("reference.png")), pixels(at("candidate.png"))], prompt, visionModel()) : "";
  const cache = join(mainRoot(root), "evidence/visual-cache", `${key}.json`);
  if (key && existsSync(cache)) {
    const reused = validateVerdict(JSON.parse(readFileSync(cache, "utf8")));
    if (reused.verdict) return { verdict: reused.verdict, cached: true };
  }
  let ask = prompt;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let agent: Result;
    try {
      agent = agentRun(["--skill", "port-vision", "--prompt", ask, "--attach", `${at("reference.png")},${at("candidate.png")}`], root);
    } catch (error) {
      // The prompt failed the redaction check (Stop): nothing was sent.
      if (error instanceof Stop) return { status: "BLOCKED", reason: error.failure.id };
      throw error;
    }
    if (agent.status !== "PASS") return { status: "INVALID", reason: "reviewer-invalid" };
    const output = String(agent.data.output ?? "");
    writeArtifact(at(`output-${attempt}.txt`), output);
    const checked = validateVerdict(extractVerdict(output));
    if (checked.verdict) {
      if (key) writeArtifact(cache, JSON.stringify(checked.verdict, null, 2));
      return { verdict: checked.verdict, cached: false };
    }
    ask = `${prompt}\n\nYour previous answer was rejected: ${checked.errors.join("; ")}. Answer again with only the rn2native-vision/1 JSON.`;
  }
  return { status: "INVALID", reason: "reviewer-invalid" };
};

/** A pair's differences and problems as noted findings, for the summary and the PR body. */
const notedOf = (r: PairResult, blocking: boolean): Noted[] => {
  const where = r.artifacts?.side_by_side ?? `${r.flow} ${r.point}`;
  if (r.reason)
    return [{ kind: "visual", finding_id: `visual-${r.point}`, severity: r.status.toLowerCase(), reason: r.reason, problem: `${r.flow} ${r.point}: ${r.detail ?? r.reason}`, locations: [where] }];
  const { failing, noted } = triageVerdict(r.verdict!);
  return [...(blocking ? [] : failing), ...noted].map((d, i) => ({
    kind: "visual",
    finding_id: `visual-${r.point}-${i + 1}`,
    severity: d.severity,
    reason: blocking ? "minor" : "report-only",
    problem: `${r.flow} ${r.point}, ${d.region}: ${d.description}`,
    locations: [where],
  }));
};

export const visualGate = (scope: GateScope): GateOutcome => {
  // From the tooling that runs the gate, never the feature's checkout: the config is protected,
  // and a worktree not synced since it landed has none.
  const config = loadVisualConfig();
  const found = pairs(scope);
  if (!found.pairs.length)
    return {
      status: "PASS",
      failures: [],
      data: { visual: { pairs: [], unpaired: found.unpaired, note: "no capture point has a screen on both sides (an RN capture from before screenshots: retake it with rn2native reference capture --replace)" } },
    };
  const results = found.pairs.map((pair) => judgePair(scope, pair, config));
  const noted = results.flatMap((r) => notedOf(r, config.blocking));
  const data = { visual: { mode: config.blocking ? "blocking" : "report-only", pairs: results, unpaired: found.unpaired, noted } };
  if (!config.blocking) return { status: "PASS", failures: [], data };
  const invalid = results.find((r) => r.status === "INVALID" || r.status === "BLOCKED");
  if (invalid) return { status: invalid.status === "BLOCKED" ? "BLOCKED" : "INVALID", failures: [{ id: invalid.reason!, message: `${invalid.flow} ${invalid.point}: ${invalid.detail ?? invalid.reason}` }], data };
  const failures = results.flatMap((r) =>
    r.verdict
      ? triageVerdict(r.verdict).failing.map((d) => ({
          id: "visual-difference",
          message: `${r.flow} ${r.point}, ${d.region}: ${d.description}`,
          region: d.region,
          bbox_pct: d.bbox_pct,
          severity: d.severity,
          fixable: d.fixable,
          artifact: r.artifacts?.side_by_side,
        }))
      : [],
  );
  return { status: failures.length ? "FAIL" : "PASS", failures, data };
};

/** `rn2native visual run`: the gate on the checkpoint's latest run, from that run's last journey. */
export const visualRun = (args: string[]): Result => {
  const { positional } = parseArgs(args, []);
  if (positional.length !== 3) throw new UsageError("rn2native visual run <feature> <checkpoint> <ios|android>");
  const [feature, checkpoint, platform] = positional as [string, string, "ios" | "android"];
  // The checkpoint's runs and journey output live in the feature's worktree.
  const root = featureRoot(feature);
  const started = latestRun(root, feature, checkpoint, platform);
  if (!started) return result("visual run", "BLOCKED", [{ id: "checkpoint-unstarted", message: `run rn2native checkpoint start ${feature} ${checkpoint} ${platform} first` }]);
  const runDir = join("evidence/runs", started.run_id);
  const cycles = readdirSync(join(root, runDir))
    .filter((name) => /^gate-\d+$/.test(name) && existsSync(join(root, runDir, name, "journey")))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  const last = cycles.at(-1);
  if (!last) return result("visual run", "BLOCKED", [{ id: "journey-unrun", message: `no journey has run for ${started.run_id}: run rn2native gate ${feature} ${checkpoint} ${platform} --through journey` }]);
  const outcome = visualGate({ feature, checkpoint, platform, root, run: started, dir: join(runDir, last) });
  return result("visual run", outcome.status, outcome.failures, outcome.data ?? {});
};
