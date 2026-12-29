// rn2native harness mutate --gate visual [--platform ios|android] [--screens <n>] [--repeat <k>] [--mutations <a,b>]
//
// Calibrates the visual gate (parity-evaluation.md §6, mutation seeding): RN reference screens, each
// paired with a copy carrying one seeded change, go through the gate's own review (askVision, the
// same prompt and model, no cache), and the result counts how often each change is caught (a
// blocker or major difference) and located (a difference's box overlaps the change). The unchanged
// copy (`none`) measures false alarms. This decides when `.rn2native/visual.json` can turn `blocking` on.
//
// The changes are made to the screenshot, not the app: content bands are found from the rows'
// edge strength, so "the title" is the first text-sized band below the status bar.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { loadAgents, modelLabel } from "./agent.ts";
import { type Result, UsageError, result } from "./result.ts";
import { ROOT, parseArgs, platformArg, stamp, writeArtifact } from "./util.ts";
import { type Difference, type Verdict, askVision, loadVisualConfig, magick, maskDraws, readMask, size, triageVerdict, visionPrompt } from "./visual.ts";
import { mainRoot } from "./worktree.ts";

export const MUTATIONS = ["none", "shift", "shrink", "swap", "drop", "recolor"] as const;
export type Mutation = (typeof MUTATIONS)[number];

/** What each seeded change stands for (parity-evaluation.md §6's list, on a screenshot). */
const MEANING: Record<Mutation, string> = {
  none: "unchanged (false-alarm check)",
  shift: "content below 40% of the screen moved down 8pt (padding)",
  shrink: "the title band scaled to 85% (font 15% smaller)",
  swap: "two text bands swapped (labels swapped)",
  drop: "a text band erased (missing element)",
  recolor: "a band's hue rotated (wrong color)",
};

export type Band = { y1: number; y2: number };

/**
 * Content bands from a per-row edge profile (0–255): runs of rows above `threshold`, joined across
 * gaps under `gap` rows, at least `min` rows tall.
 */
export const bandsOf = (profile: number[], threshold = 4, gap = 6, min = 12): Band[] => {
  const bands: Band[] = [];
  let open: Band | null = null;
  let quiet = 0;
  profile.forEach((value, y) => {
    if (value > threshold) {
      if (!open) open = { y1: y, y2: y };
      open.y2 = y;
      quiet = 0;
    } else if (open && ++quiet > gap) {
      bands.push(open);
      open = null;
    }
  });
  if (open) bands.push(open);
  return bands.filter((b) => b.y2 - b.y1 + 1 >= min);
};

/** The rows' edge strength: a 1-pixel-wide column, one gray value per row. */
const profileOf = (path: string, height: number): number[] => {
  const out = magick([path, "-alpha", "off", "-colorspace", "Gray", "-morphology", "Edge", "Diamond:1", "-scale", `1x${height}!`, "-depth", "8", "txt:-"]);
  const values: number[] = new Array(height).fill(0);
  for (const line of out.stdout.split("\n")) {
    const m = /^0,(\d+):.*?gray\((\d+)/.exec(line) ?? /^0,(\d+): \((\d+)/.exec(line);
    if (m) values[Number(m[1])] = Number(m[2]);
  }
  return values;
};

/** Whether two boxes (fractions, `[x1, y1, x2, y2]`) overlap. */
export const overlaps = (a: number[], b: number[]): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

type Seeded = { region: [number, number, number, number] | null; skipped?: string };

/**
 * Writes `to`: `from` with one seeded change. `top` is the first row below the masked status bar,
 * `scale` pixels per point. Returns the changed region as fractions, or why the screen has no
 * place for the change.
 */
const seed = (mutation: Mutation, from: string, to: string, w: number, h: number, top: number, scale: number): Seeded => {
  const bands = bandsOf(profileOf(from, h)).filter((b) => b.y1 >= top && b.y2 < h * 0.88);
  const text = bands.filter((b) => b.y2 - b.y1 + 1 <= h * 0.08);
  const frac = (b: Band): [number, number, number, number] => [0, b.y1 / h, 1, (b.y2 + 1) / h];
  const crop = (b: Band) => `${w}x${b.y2 - b.y1 + 1}+0+${b.y1}`;
  const bg = (b: Band) => `${from}[1x1+2+${Math.max(b.y1 - 2, 0)}]`;
  const copy = () => magick([from, to]);
  switch (mutation) {
    case "none":
      copy();
      return { region: null };
    case "shift": {
      const y = Math.round(h * 0.4);
      const dy = Math.round(8 * scale);
      magick([from, "(", from, "-crop", `${w}x${h - y - dy}+0+${y}`, "+repage", ")", "-geometry", `+0+${y + dy}`, "-composite", to]);
      return { region: [0, y / h, 1, 1] };
    }
    case "shrink": {
      const b = text[0];
      if (!b) return { region: null, skipped: "no text band" };
      const bh = b.y2 - b.y1 + 1;
      const [nw, nh] = [Math.round(w * 0.85), Math.round(bh * 0.85)];
      magick([from, "(", bg(b), "-scale", `${w}x${bh}!`, ")", "-geometry", `+0+${b.y1}`, "-composite", "(", from, "-crop", crop(b), "+repage", "-resize", `${nw}x${nh}!`, ")", "-geometry", `+${Math.round((w - nw) / 2)}+${b.y1 + Math.round((bh - nh) / 2)}`, "-composite", to]);
      return { region: frac(b) };
    }
    case "swap": {
      const [a, b] = text;
      if (!a || !b) return { region: null, skipped: "fewer than two text bands" };
      magick([
        from,
        "(", bg(a), "-scale", `${w}x${a.y2 - a.y1 + 1}!`, ")", "-geometry", `+0+${a.y1}`, "-composite",
        "(", bg(b), "-scale", `${w}x${b.y2 - b.y1 + 1}!`, ")", "-geometry", `+0+${b.y1}`, "-composite",
        "(", from, "-crop", crop(b), "+repage", ")", "-geometry", `+0+${a.y1}`, "-composite",
        "(", from, "-crop", crop(a), "+repage", ")", "-geometry", `+0+${b.y1}`, "-composite",
        to,
      ]);
      return { region: [0, a.y1 / h, 1, (Math.max(a.y2, b.y2) + 1) / h] };
    }
    case "drop": {
      const b = text[1] ?? text[0];
      if (!b) return { region: null, skipped: "no text band" };
      magick([from, "(", bg(b), "-scale", `${w}x${b.y2 - b.y1 + 1}!`, ")", "-geometry", `+0+${b.y1}`, "-composite", to]);
      return { region: frac(b) };
    }
    case "recolor": {
      const b = bands.toSorted((x, y) => y.y2 - y.y1 - (x.y2 - x.y1))[0];
      if (!b) return { region: null, skipped: "no band" };
      magick([from, "-region", crop(b), "-modulate", "100,100,150", "+region", to]);
      return { region: frac(b) };
    }
  }
};

/** RN reference screens with a mask that cleared them: the first run of each capture. */
export const referenceScreens = (root: string, platform: string): string[] => {
  const base = join(mainRoot(root), "evidence/rn-reference", platform);
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      // `b` repeats `a`; a `-failed-` capture failed its null test and was kept aside.
      if (!statSync(path).isDirectory() || name === "b" || name.includes("-failed-")) continue;
      if (existsSync(join(path, "screen.png")) && readMask(path)?.hierarchy) found.push(path);
      else walk(path);
    }
  };
  if (existsSync(base)) walk(base);
  return found;
};

type Row = { screen: string; mutation: Mutation; repeat: number; status: string; caught: boolean | null; located: boolean | null; region: number[] | null; differences?: Difference[]; skipped?: string; dir: string };

/** Per mutation: runs, caught and located (for `none`, caught counts false alarms). */
export const summarize = (rows: Row[]) =>
  Object.fromEntries(
    MUTATIONS.map((m) => {
      const ran = rows.filter((r) => r.mutation === m && r.caught !== null);
      const located = ran.filter((r) => r.located);
      return [m, { meaning: MEANING[m], runs: ran.length, caught: ran.filter((r) => r.caught).length, located: located.length, skipped: rows.filter((r) => r.mutation === m && r.skipped).length }];
    }),
  );

const visualMutate = (options: Record<string, string>, root: string): Result => {
  const [platform] = platformArg(options.platform ?? "ios");
  const count = Number(options.screens ?? 3);
  const repeat = Number(options.repeat ?? 1);
  const mutations = (options.mutations?.split(",") ?? [...MUTATIONS]) as Mutation[];
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(repeat) || repeat < 1 || mutations.some((m) => !MUTATIONS.includes(m)))
    throw new UsageError(`rn2native harness mutate --gate visual [--platform ios|android] [--screens <n>] [--repeat <k>] [--mutations ${MUTATIONS.join(",")}]`);
  const config = loadVisualConfig();
  const screens = referenceScreens(root, platform).slice(0, count);
  if (!screens.length)
    return result("harness mutate", "BLOCKED", [{ id: "no-screens", message: `no RN reference screen on ${platform} has screen.png and a mask: retake captures (rn2native run does it before port steps)` }]);
  const out = join("evidence/harness", `${stamp()}-visual-${platform}`);
  const band = config.mask[platform] ?? { top: 0, bottom: 0 };
  const rows: Row[] = [];
  for (const screen of screens) {
    const name = relative(join(mainRoot(root), "evidence/rn-reference", platform), screen).replace(/[^\w.-]+/g, "_");
    const dims = size(join(screen, "screen.png"));
    const mask = readMask(screen)!;
    if (!dims) continue;
    const [w, h] = dims;
    const scale = mask.root[0] > 0 ? w / mask.root[0] : 3;
    const cleared = join(root, out, name, "reference.png");
    writeArtifact(cleared, "");
    magick([join(screen, "screen.png"), "-fill", "black", ...maskDraws(w, h, band, mask).flatMap((d) => ["-draw", d]), cleared]);
    for (const mutation of mutations)
      for (let k = 1; k <= repeat; k++) {
        const dir = join(out, name, `${mutation}-${k}`);
        const at = (file: string) => join(root, dir, file);
        writeArtifact(at("reference.png"), "");
        magick([cleared, at("reference.png")]);
        const seeded = seed(mutation, cleared, at("candidate.png"), w, h, Math.ceil(h * band.top) + 1, scale);
        const row: Row = { screen: name, mutation, repeat: k, status: "", caught: null, located: null, region: seeded.region, dir };
        if (seeded.skipped) {
          rows.push({ ...row, status: "SKIPPED", skipped: seeded.skipped });
          continue;
        }
        magick([at("reference.png"), at("candidate.png"), "+append", at("side-by-side.png")]);
        const asked = askVision(root, at, visionPrompt(platform, `${name} (calibration)`, "- the whole screen", config.allowlist), { cache: false });
        if ("reason" in asked) {
          rows.push({ ...row, status: asked.status, skipped: asked.reason });
          continue;
        }
        const verdict: Verdict = asked.verdict;
        const failing = triageVerdict(verdict).failing;
        const caught = failing.length > 0;
        const located = mutation === "none" ? null : failing.some((d) => overlaps(d.bbox_pct, seeded.region!));
        rows.push({ ...row, status: verdict.verdict, caught, located, differences: verdict.differences });
      }
  }
  const summary = summarize(rows);
  writeArtifact(join(root, out, "report.json"), JSON.stringify({ schema: "rn2native-harness-visual/1", platform, model: modelLabel(loadAgents(), "vision") || null, screens: screens.length, repeat, summary, rows }, null, 2));
  return result("harness mutate", "PASS", [], { gate: "visual", platform, screens: screens.length, repeat, summary, report: join(out, "report.json") }, { artifacts: out });
};

export const harness = (args: string[], root = ROOT): Result => {
  const [sub, ...rest] = args;
  const { options } = parseArgs(rest, ["gate", "platform", "screens", "repeat", "mutations"]);
  if (sub !== "mutate" || !options.gate) throw new UsageError("rn2native harness mutate --gate visual [--platform ios|android] [--screens <n>] [--repeat <k>] [--mutations <a,b>]");
  if (options.gate !== "visual")
    return result("harness mutate", "BLOCKED", [{ id: "not-implemented", message: `rn2native harness mutate --gate ${options.gate} isn't built: the state, trace and persisted-state comparators run through src/parity/mutate.ts` }]);
  return visualMutate(options, root);
};
