// Reads docs/parity-manifest.yaml (format: parity-evaluation.md §2).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

import { Stop } from "./result.ts";

/**
 * `hold`: a short-lived state's GraphQL operations, which its flow holds so the screen stays in it.
 * `empty`: an empty state's operations, whose lists its flow empties so the screen shows it.
 * `fail`: an error state's operations, which its flow fails so the app takes its error path.
 */
export type State = { id: string; session: string; access?: string | Record<string, string | boolean>; fixture: string; entry?: string; note?: string; hold?: string[]; empty?: string[]; fail?: string[] };
export type Feature = { feature: string; screens?: string[]; rn_sources: string[]; risk: string; states: State[]; bug_parity: string[]; status: Record<string, string> };
export type Flow = { id: string; kind: string; journey?: string; source?: string; fixture?: string; screens?: string[]; requires?: string[]; guards?: string[]; checks?: string[] };
export type Manifest = { schema: string; reference: string; features: Feature[]; flows: Flow[]; retired: Array<Record<string, string>> };

export const loadManifest = (root: string): Manifest => parse(readFileSync(join(root, "docs/parity-manifest.yaml"), "utf8"));

export const findFeature = (manifest: Manifest, id: string): Feature => {
  const feature = manifest.features.find((f) => f.feature === id);
  if (!feature) throw new Stop("BLOCKED", { id: "feature-unknown", message: `${id} isn't a feature in docs/parity-manifest.yaml` });
  return feature;
};

/**
 * A feature's name as a worker typed it: the manifest's own id, or, for a name without its area
 * (`day-celebration`), the one feature `<area>.<name>` when exactly one is. Workers have dropped
 * the area despite their skill's warning; anything else is left for the command to refuse.
 */
export const featureName = (manifest: Manifest, name: string): string => {
  if (name.includes(".") || manifest.features.some((f) => f.feature === name)) return name;
  const matches = manifest.features.filter((f) => f.feature.endsWith(`.${name}`));
  return matches.length === 1 ? matches[0].feature : name;
};

/** The feature's states that the retirement review hasn't retired. */
export const liveStates = (manifest: Manifest, feature: Feature): State[] => {
  const retired = new Set(manifest.retired.map((r) => r.state).filter(Boolean));
  return feature.states.filter((state) => !retired.has(state.id));
};

/** Flows that require this feature (by feature id, or a checkpoint of it). */
export const flowsFor = (manifest: Manifest, id: string): Flow[] =>
  manifest.flows.filter((flow) => (flow.requires ?? []).some((r) => r === id || r.startsWith(`${id}/`)));

/** A state's `access` as `--access` takes it: the level, or the map of access fields as JSON (keys sorted, so equal maps compare equal). */
export const accessArg = (access: State["access"]): string | undefined =>
  access === undefined ? undefined : typeof access === "string" ? access : JSON.stringify(Object.fromEntries(Object.entries(access).sort(([a], [b]) => a.localeCompare(b))));
