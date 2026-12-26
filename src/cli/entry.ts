// Entry paths (#115): the screens a feature's states are reached through, and the features that
// own them. A state is reached through its manifest `entry` flow (and the subflows it runs), or,
// with none, from the launch its session starts on: Initialise signed out, Today signed in. A
// checkpoint flow that has to cross another feature's screen can't pass the journey until that
// feature is ported, so `rn2native run` stops before the plan instead of after two port attempts.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";

import { type Manifest, liveStates, loadManifest } from "./manifest.ts";
import { launchScreen, screenOfRootId, screenTestIdPattern } from "../launch.ts";


/**
 * Test ids a flow (and the subflows it runs, in place) waits for, taps or finds, in order. Not
 * assertNotVisible, optional steps or conditional subflows: they don't cross a screen. A subflow's
 * `${NAME}` ids take the `env` its runFlow passes.
 */
export const flowTestIds = (path: string, env: Record<string, string> = {}, stack: string[] = []): string[] => {
  const file = resolve(path);
  if (stack.includes(file) || !existsSync(file)) return [];
  const ids: string[] = [];
  const fill = (id: string) => id.replace(/\$\{(\w+)\}/g, (whole, name: string) => env[name] ?? whole);
  // A conditional subflow (`when:`) or an `optional` step is a branch the path may not take.
  const walk = (node: unknown, key?: string): void => {
    if (key === "assertNotVisible") return;
    if (node && typeof node === "object" && !Array.isArray(node) && ((node as { optional?: unknown }).optional === true || "when" in node)) return;
    if (Array.isArray(node)) for (const item of node) walk(item);
    else if (node && typeof node === "object")
      for (const [k, v] of Object.entries(node)) {
        if (k === "id" && typeof v === "string") ids.push(fill(v));
        else if (k === "runFlow") {
          if (v && typeof v === "object" && "when" in v) continue;
          const sub = typeof v === "string" ? v : (v as { file?: string } | null)?.file;
          const given = (v as { env?: Record<string, unknown> } | null)?.env ?? {};
          const subEnv = Object.fromEntries(Object.entries(given).map(([name, value]) => [name, fill(String(value))]));
          if (sub) ids.push(...flowTestIds(join(dirname(file), sub), subEnv, [...stack, file]));
          if (v && typeof v === "object") walk((v as { commands?: unknown }).commands);
        } else walk(v, k);
      }
  };
  for (const doc of parseAllDocuments(readFileSync(file, "utf8"))) walk(doc.toJS());
  return ids;
};

/**
 * The screen a test id belongs to: a root id's by the project's pattern (`screen_test_id`), else
 * the known screen the id starts with (`Login_Button` → Login), else null.
 */
export const screenOf = (id: string, screens: string[], pattern = screenTestIdPattern()): string | null => {
  const root = screenOfRootId(id, pattern);
  if (root) return root;
  const lower = id.toLowerCase();
  return [...screens].sort((a, b) => b.length - a.length).find((screen) => lower.startsWith(screen.toLowerCase()) && !/[a-z0-9]/.test(id[screen.length] ?? "_")) ?? null;
};

/** Whether a flow's screen, which may be a template (`AssessmentGrading${GRADE}`), can be `screen`. */
export const canBe = (flowScreen: string, screen: string): boolean =>
  new RegExp(`^${flowScreen.split(/\$\{[^}]*\}/).map((part) => part.replace(/[.*+?^()|[\]\\{}$]/g, "\\$&")).join(".*")}$`).test(screen);

export type EntryBlocker = { state: string; via: string; features: string[] };

/**
 * The states of `feature` whose entry path crosses a screen owned by another feature that isn't
 * `accepted` on `platform`, with those features.
 */
export const entryBlockers = (root: string, manifest: Manifest, featureId: string, platform: string): EntryBlocker[] => {
  const owner = new Map<string, string>();
  for (const f of manifest.features) for (const screen of f.screens ?? []) owner.set(screen, f.feature);
  const accepted = (id: string) => manifest.features.find((f) => f.feature === id)?.status?.[platform] === "accepted";
  const feature = manifest.features.find((f) => f.feature === featureId);
  if (!feature) return [];
  const blockers: EntryBlocker[] = [];
  for (const state of liveStates(manifest, feature)) {
    const via = state.entry ?? `the ${state.session} launch`;
    // An entry flow goes on past the state: its path is what it crosses before the feature's own screens.
    const known = manifest.features.flatMap((f) => f.screens ?? []);
    const ids = state.entry ? flowTestIds(join(root, state.entry)).map((id) => screenOf(id, known)).filter((s): s is string => s !== null) : [];
    const own = manifest.features.find((f) => f.feature === featureId)?.screens ?? [];
    const reached = ids.findIndex((s) => own.some((screen) => canBe(s, screen)));
    const screens = state.entry ? ids.slice(0, reached < 0 ? ids.length : reached) : [launchScreen(state.session)].filter((s): s is string => Boolean(s));
    const features = [...new Set(screens.map((s) => owner.get(s)).filter((f): f is string => !!f && f !== featureId && !accepted(f)))].sort();
    if (features.length) blockers.push({ state: state.id, via, features });
  }
  return blockers;
};

/** The first feature in manifest order not yet accepted on `platform` whose states are all reachable. */
export const nextReachable = (root: string, manifest: Manifest, platform: string): string | null =>
  manifest.features.find((f) => f.status?.[platform] !== "accepted" && entryBlockers(root, manifest, f.feature, platform).length === 0)?.feature ?? null;

export type Reachability = { blocked: Array<EntryBlocker & { platform: string }>; next_reachable: Record<string, string | null> };

/** `feature`'s entry blockers on each of `platforms`, and the next reachable feature on each. */
export const reachability = (root: string, featureId: string, platforms: readonly string[]): Reachability => {
  const manifest = loadManifest(root);
  return {
    blocked: platforms.flatMap((platform) => entryBlockers(root, manifest, featureId, platform).map((b) => ({ platform, ...b }))),
    next_reachable: Object.fromEntries(platforms.map((platform) => [platform, nextReachable(root, manifest, platform)])),
  };
};

/** One line per platform: the features to port first. */
export const blockedMessage = (featureId: string, blocked: Reachability["blocked"]): string[] =>
  [...new Set(blocked.map((b) => b.platform))].map((platform) => {
    const rows = blocked.filter((b) => b.platform === platform);
    const features = [...new Set(rows.flatMap((b) => b.features))].sort();
    return `${featureId} on ${platform}: ${rows.length} state(s) are reached through unported screens (${rows.map((b) => `${b.state} via ${b.via}`).join("; ")}); port first: ${features.join(", ")}`;
  });
