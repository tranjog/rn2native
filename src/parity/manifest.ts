// Checks docs/parity-manifest.yaml against its generated inputs, and drafts entries for what it
// doesn't cover yet.
//
//   rn2native manifest check [--complete]   errors exit 1; uncovered screens and flows are gaps,
//                                         which fail only with --complete, as do deferred items
//   rn2native manifest draft [<area> ...]   prints feature and flow entries for uncovered screens
//                                         and flows, to curate into the manifest; --write makes a
//                                         project's first manifest of them
//
// Inputs:
//   shared/test-ids/test-ids.json  screens (rn2native sync-reference)
//   shared/e2e/FLOWS.md            journey table: flow → screens (the project's, once it has flows)
//   shared/e2e/flows/*.yaml        `# fixture:` and `# guards:` headers
//
// The manifest is curated by hand. Fields copied from the inputs (a flow's `source`, `fixture`,
// `screens` and `rn_guards`) must match them, so drift in the reference shows up here.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Document, isMap, isScalar, parse, visit } from "yaml";

import { rnAppPath } from "../app.ts";
import { ROOT } from "../home.ts";

const MANIFEST = "docs/parity-manifest.yaml";
const FLOWS_DIR = "shared/e2e/flows";
const FIXTURES_DIR = "shared/e2e/fixtures";
const SCHEMA = "rn2native-manifest/1";

const STATUS = ["pending", "in-progress", "accepted", "retired"];
const HUMAN = ["pending", "accepted"];
const RISK = ["normal", "high"];
const KINDS = ["maestro", "manual"];
const PLATFORMS = ["ios", "android"];
const FEATURE_ID = /^[a-z]+(\.[a-z0-9-]+)+$/;
const STATE_ID = /^[a-z]+(\.[a-z0-9-]+)+$/;
const FLOW_ID = /^[a-z0-9-]+$/;
// `none` means nothing is seeded. Whether the user is signed in is the state's `session`.
const NO_FIXTURE = "none";
const SESSIONS = ["signed-in", "signed-out"];
// A state's `access`: the account's access level, or a map of access fields (a level field and
// per-product flags) as `--access <json>` seeds them. What the levels and flags are is the
// project's: config `parity.access` { levels, level_field, flags }. Without it any level, and any
// map of a string level and boolean flags, is accepted.
type AccessSettings = { levels?: string[]; level_field?: string; flags?: string[] };

const projectConfig = (): Record<string, any> => (exists(".rn2native/config.json") ? JSON.parse(read(".rn2native/config.json")) : {});

/** Why a state's `access` is invalid, or undefined when it's a level or a valid map of access fields. */
export const accessError = (access: unknown, settings: AccessSettings = {}): string | undefined => {
  const { levels, flags } = settings;
  const levelField = settings.level_field ?? "accessLevel";
  const level = (value: unknown) => typeof value === "string" && (!levels || levels.includes(value));
  if (typeof access === "string") return level(access) ? undefined : `access must be one of ${levels!.join(", ")}, or a map of access fields`;
  if (!access || typeof access !== "object" || Array.isArray(access)) return "access must be an access level or a map of access fields";
  const fields = Object.entries(access);
  if (!fields.length) return "access is an empty map";
  for (const [key, value] of fields) {
    if (key === levelField) {
      if (!level(value)) return `access.${levelField} must be ${levels ? `one of ${levels.join(", ")}` : "a string"}`;
    } else if (flags && !flags.includes(key)) return `access.${key} isn't an access field (${[levelField, ...flags].join(", ")})`;
    else if (typeof value !== "boolean") return `access.${key} must be true or false`;
  }
  return undefined;
};

// Screens' areas. A screen's area comes from its folder: the group folder under the screens
// folder (`screens/cart-screens/cart-detail/` → cart), else the first word of its own folder or
// file (`screens/Checkout.tsx` → checkout). Config `parity.areas` maps path prefixes to areas where
// that guesses wrong: { "app/screens/assessment-screens/": "assess" }.
const CONTAINERS = /^(screens|features|modules|pages|views|scenes|containers|routes|app)$/i;

const kebab = (text: string) =>
  text
    .replace(/\.[jt]sx?$/, "")
    .replace(/[()[\]]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();
const stem = (text: string) => kebab(text).replace(/-?screens?$/, "") || kebab(text);

/**
 * A screen's area, its source in the RN app (its own folder, or its file when it has none) and its
 * name within the area: `screens/cart-screens/cart-detail/x.tsx` → cart.detail,
 * `features/checkout/screens/PaymentScreen.tsx` → checkout.payment, `screens/Cart/CartScreen.tsx`
 * → cart.index, `app/(shop)/basket.tsx` → shop.basket.
 */
export const placeScreen = (file: string, overrides: Record<string, string> = {}): { area: string; dir: string; name: string } => {
  const parts = file.split("/");
  const base = parts.pop()!;
  const containers = parts.flatMap((part, i) => (CONTAINERS.test(part) ? [i] : []));
  const container = containers.at(-1) ?? -1;
  const after = parts.slice(container + 1);
  // A feature folder holding its own screens folder: features/<area>/screens/…
  const feature = containers.length >= 2 && containers.at(-1)! - containers.at(-2)! >= 2 ? parts[containers.at(-2)! + 1] : null;
  const routeGroup = after.length && /^\(.+\)$/.test(after.at(-1)!) ? after.at(-1)! : null;
  const fileIsScreen = !after.length || routeGroup !== null;
  const own = fileIsScreen ? base : after.at(-1)!;
  const dir = fileIsScreen ? file : `${parts.join("/")}/`;
  const group = feature ?? routeGroup ?? (after.length >= 2 ? after[0] : null);
  const override = Object.entries(overrides)
    .filter(([prefix]) => file.startsWith(prefix))
    .sort(([a], [b]) => b.length - a.length)[0]?.[1];
  const area = override ?? (group ? stem(group) : stem(own).split("-")[0]);
  let name = stem(own);
  for (const prefix of [`${group ? stem(group) : area}-`, `${area}-`]) if (name.startsWith(prefix) && name.length > prefix.length) name = name.slice(prefix.length);
  if (name === area || name === (group && stem(group))) name = "index";
  return { area, dir, name };
};

// Slices a deferred item can wait for: the screen areas, the areas features are named in, `app`
// (features with no screen), `harness` (parity tooling and test accounts) and `review` (the
// retirement review).
const BUILT_IN_SLICES = ["app", "harness", "review"];
const DEFERRED_ID = /^[a-z0-9-]+$/;

type Screen = { name: string; file: string; session?: string; area: string; dir: string; id: string };
type FlowInput = { id: string; source: string; fixture: string; guards: string[]; screens: string[] };

type State = { id: string; session?: string; access?: string | Record<string, unknown>; fixture?: string; entry?: string; note?: string; hold?: string[]; empty?: string[]; fail?: string[] };
type Feature = {
  feature: string;
  screens?: string[];
  rn_sources?: string[];
  risk?: string;
  states?: State[];
  checkpoints?: string[];
  bug_parity?: string[];
  status?: Record<string, string>;
};
type Flow = {
  id: string;
  kind: string;
  journey?: string;
  source?: string;
  fixture?: string;
  screens?: string[];
  rn_guards?: string[];
  requires?: string[];
  guards?: string[];
  checks?: string[];
  human?: Record<string, string>;
};
// `component` retires UI that isn't a screen, by its reference/rn path; `on` limits that to one
// screen when the component is also used elsewhere.
type Retired = { screen?: string; flow?: string; state?: string; component?: string; on?: string; reason: string };
type Deferred = { id: string; slice: string; note: string };
type Manifest = {
  schema: string;
  reference: string;
  features: Feature[];
  flows: Flow[];
  retired: Retired[];
  deferred: Deferred[];
};

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const exists = (path: string): boolean => existsSync(join(ROOT, path));

// --- Inputs -------------------------------------------------------------------------------

const loadScreens = (): Map<string, Screen> => {
  const json = JSON.parse(read("shared/test-ids/test-ids.json")) as {
    screens: Record<string, { file: string; session?: string }>;
  };
  const screens = new Map<string, Screen>();
  const overrides = (projectConfig().parity?.areas ?? {}) as Record<string, string>;
  for (const [name, { file, session }] of Object.entries(json.screens)) {
    const place = placeScreen(file, overrides);
    screens.set(name, { name, file, session, area: place.area, dir: `${rnAppPath()}/${place.dir}`, id: `${place.area}.${place.name}` });
  }
  return screens;
};

// `# key: value` headers; continuation lines start with `#` and three spaces.
const header = (text: string, key: string): string[] => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`# ${key}:`));
  if (start < 0) return [];
  const words = [lines[start].slice(`# ${key}:`.length)];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("#   ")) break;
    words.push(line.slice(1));
  }
  return words.join(" ").split(/\s+/).filter(Boolean);
};

const loadFlows = (screens: Map<string, Screen>): Map<string, FlowInput> => {
  const table = new Map<string, { journey: string; screens: string[] }>();
  // A project starts with no flows: both inputs are optional.
  for (const line of (exists("shared/e2e/FLOWS.md") ? read("shared/e2e/FLOWS.md") : "").split("\n")) {
    const match = line.match(/^\| (.+?) \| \[`([a-z0-9-]+)`\]\(flows\/[a-z0-9-]+\.yaml\) \| (.+?) \|/);
    if (!match) continue;
    const named = match[3].match(/[A-Za-z]+/g) ?? [];
    table.set(match[2], { journey: match[1], screens: named.filter((name) => screens.has(name)) });
  }
  const flows = new Map<string, FlowInput>();
  for (const file of (exists(FLOWS_DIR) ? readdirSync(join(ROOT, FLOWS_DIR)) : []).filter((f) => f.endsWith(".yaml")).sort()) {
    const id = basename(file, ".yaml");
    const text = read(join(FLOWS_DIR, file));
    flows.set(id, {
      id,
      source: `${FLOWS_DIR}/${file}`,
      fixture: header(text, "fixture")[0] ?? NO_FIXTURE,
      guards: header(text, "guards"),
      screens: table.get(id)?.screens ?? [],
    });
  }
  return flows;
};

const loadFixtures = (): Set<string> =>
  new Set([
    NO_FIXTURE,
    ...(exists(FIXTURES_DIR) ? readdirSync(join(ROOT, FIXTURES_DIR)) : [])
      .filter((f) => f.endsWith(".json"))
      .map((f) => basename(f, ".json")),
  ]);

const loadManifest = (): Manifest => {
  if (!exists(MANIFEST)) {
    return { schema: SCHEMA, reference: "", features: [], flows: [], retired: [], deferred: [] };
  }
  const manifest = parse(read(MANIFEST)) as Partial<Manifest>;
  return {
    schema: manifest.schema ?? "",
    reference: manifest.reference ?? "",
    features: manifest.features ?? [],
    flows: manifest.flows ?? [],
    retired: manifest.retired ?? [],
    deferred: manifest.deferred ?? [],
  };
};

// --- Check --------------------------------------------------------------------------------

const sameList = (a: string[] = [], b: string[] = []): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

const check = (complete: boolean): number => {
  const screens = loadScreens();
  const flowInputs = loadFlows(screens);
  const fixtures = loadFixtures();
  const manifest = loadManifest();
  const errors: string[] = [];
  const gaps: string[] = [];
  const error = (where: string, message: string) => errors.push(`${where}: ${message}`);

  if (manifest.schema !== SCHEMA) error(MANIFEST, `schema must be ${SCHEMA}`);
  if (!manifest.reference) error(MANIFEST, "reference must name the RN freeze tag and commit");

  const retiredScreens = new Set(manifest.retired.flatMap((r) => (r.screen ? [r.screen] : [])));
  const retiredFlows = new Set(manifest.retired.flatMap((r) => (r.flow ? [r.flow] : [])));
  for (const r of manifest.retired) {
    const targets = [r.screen, r.flow, r.state, r.component].filter(Boolean);
    const name = targets[0] ?? "entry";
    if (targets.length !== 1) error("retired", `${name}: name exactly one of screen, flow, state, component`);
    if (!r.reason) error("retired", `${name} needs a reason`);
    if (r.screen && !screens.has(r.screen)) error("retired", `unknown screen ${r.screen}`);
    if (r.component && (!r.component.startsWith("reference/rn/") || !exists(r.component))) {
      error("retired", `component ${r.component} does not exist`);
    }
    if (r.on && !r.component) error("retired", `${name}: on applies to components only`);
    if (r.on && !screens.has(r.on)) error("retired", `${name}: on names unknown screen ${r.on}`);
  }

  // Features
  const featureIds = new Set<string>();
  const checkpointsByFeature = new Map<string, Set<string>>();
  const owner = new Map<string, string>();
  const stateIds = new Set<string>();
  for (const f of manifest.features) {
    const where = `feature ${f.feature}`;
    if (!FEATURE_ID.test(f.feature ?? "")) error(where, "id must be <area>.<name>, lowercase");
    if (featureIds.has(f.feature)) error(where, "duplicate id");
    featureIds.add(f.feature);
    checkpointsByFeature.set(f.feature, new Set(f.checkpoints ?? []));

    for (const name of f.screens ?? []) {
      if (!screens.has(name)) error(where, `unknown screen ${name}`);
      else if (owner.has(name)) error(where, `screen ${name} already belongs to ${owner.get(name)}`);
      else if (retiredScreens.has(name)) error(where, `screen ${name} is retired`);
      owner.set(name, f.feature);
    }
    if (!f.rn_sources?.length) error(where, "rn_sources is empty");
    for (const source of f.rn_sources ?? []) {
      if (!source.startsWith("reference/rn/") || !exists(source)) error(where, `rn_sources: ${source} does not exist`);
    }
    if (!RISK.includes(f.risk ?? "")) error(where, `risk must be one of ${RISK.join(", ")}`);
    if (!f.states?.length) error(where, "has no states");
    for (const s of f.states ?? []) {
      if (!STATE_ID.test(s.id ?? "") || !s.id.startsWith(`${f.feature}.`)) {
        error(where, `state ${s.id} must start with ${f.feature}.`);
      }
      if (stateIds.has(s.id)) error(where, `duplicate state ${s.id}`);
      stateIds.add(s.id);
      if (!SESSIONS.includes(s.session ?? "")) error(where, `state ${s.id}: session must be one of ${SESSIONS.join(", ")}`);
      const invalidAccess = s.access === undefined ? undefined : accessError(s.access, projectConfig().parity?.access);
      if (invalidAccess) error(where, `state ${s.id}: ${invalidAccess}`);
      if (s.access !== undefined && s.session !== "signed-in") error(where, `state ${s.id}: access needs session signed-in`);
      if (!s.fixture || !fixtures.has(s.fixture)) {
        error(where, `state ${s.id}: fixture must be one of ${[...fixtures].join(", ")}`);
      }
      if (s.entry && !exists(s.entry)) error(where, `state ${s.id}: entry ${s.entry} does not exist`);
      // A short-lived state (a loading spinner): the GraphQL operations a flow holds to stay in it (#42).
      // An empty state (nothing scheduled): the operations whose lists a flow empties to show it.
      // An error state (a session that can't be refreshed): the operations a flow fails to reach it.
      for (const key of ["hold", "empty", "fail"] as const) {
        const names = s[key];
        if (names === undefined) continue;
        const operations = Object.keys(JSON.parse(read("shared/graphql/operations.json")));
        if (!Array.isArray(names) || !names.length || !names.every((name) => operations.includes(name))) {
          error(where, `state ${s.id}: ${key} must list operations in shared/graphql/operations.json`);
        }
      }
    }
    for (const p of PLATFORMS) {
      if (!STATUS.includes(f.status?.[p] ?? "")) error(where, `status.${p} must be one of ${STATUS.join(", ")}`);
    }
  }

  // A requirement on a missing feature is a later slice only if it's the id `draft` would give
  // an uncovered screen; anything else is a typo.
  const laterSlice = new Set(
    [...screens.values()].filter((s) => !owner.has(s.name) && !retiredScreens.has(s.name)).map(featureId),
  );

  // Flows
  const flowIds = new Set<string>();
  for (const flow of manifest.flows) {
    const where = `flow ${flow.id}`;
    if (!FLOW_ID.test(flow.id ?? "")) error(where, "id must be lowercase-kebab");
    if (flowIds.has(flow.id)) error(where, "duplicate id");
    flowIds.add(flow.id);
    if (!KINDS.includes(flow.kind)) error(where, `kind must be one of ${KINDS.join(", ")}`);

    if (flow.kind === "maestro") {
      const input = flowInputs.get(flow.id);
      if (!input) {
        error(where, `no ${FLOWS_DIR}/${flow.id}.yaml`);
      } else {
        if (flow.source !== input.source) error(where, `source must be ${input.source}`);
        if (flow.fixture !== input.fixture) error(where, `fixture must be ${input.fixture} (flow header)`);
        if (!sameList(flow.screens, input.screens)) {
          error(where, `screens must be [${input.screens.join(", ")}] (FLOWS.md)`);
        }
        if (!sameList(flow.rn_guards, input.guards)) error(where, "rn_guards must match the flow's # guards: header");
      }
    } else if (flow.kind === "manual") {
      if (!flow.journey) error(where, "manual flows need a journey");
      if (!flow.checks?.length) error(where, "manual flows list their steps in checks");
      if (!flow.fixture || !fixtures.has(flow.fixture)) error(where, `fixture must be one of ${[...fixtures].join(", ")}`);
      for (const name of flow.screens ?? []) if (!screens.has(name)) error(where, `unknown screen ${name}`);
    }

    if (!flow.requires?.length) error(where, "requires is empty");
    for (const requirement of flow.requires ?? []) {
      const [feature, checkpoint] = requirement.split("/");
      if (!featureIds.has(feature)) {
        if (laterSlice.has(feature)) gaps.push(`${where}: requires ${feature}, which a later slice adds`);
        else error(where, `requires unknown feature ${feature}`);
      } else if (checkpoint && !checkpointsByFeature.get(feature)?.has(checkpoint)) {
        error(where, `requires ${requirement}, but ${feature} has no checkpoint ${checkpoint}`);
      }
    }
    // Every screen a flow passes through must be required, directly or by a later slice.
    for (const name of flow.screens ?? []) {
      const feature = owner.get(name);
      if (feature && !(flow.requires ?? []).some((r) => r.split("/")[0] === feature)) {
        error(where, `passes through ${name} but does not require ${feature}`);
      }
    }
    for (const guard of flow.guards ?? []) {
      if (!/^(ios|android)\//.test(guard)) error(where, `guards name native paths; ${guard} is not under ios/ or android/`);
    }
    for (const p of PLATFORMS) {
      if (!HUMAN.includes(flow.human?.[p] ?? "")) error(where, `human.${p} must be one of ${HUMAN.join(", ")}`);
    }
  }

  // Deferred: work a later slice must pick up.
  const SLICES = [...new Set([...[...screens.values()].map((s) => s.area), ...manifest.features.map((f) => f.feature.split(".")[0]), ...BUILT_IN_SLICES])];
  const deferredIds = new Set<string>();
  for (const d of manifest.deferred) {
    const where = `deferred ${d.id}`;
    if (!DEFERRED_ID.test(d.id ?? "")) error(where, "id must be lowercase-kebab");
    if (deferredIds.has(d.id)) error(where, "duplicate id");
    deferredIds.add(d.id);
    if (!SLICES.includes(d.slice)) error(where, `slice must be one of ${SLICES.join(", ")}`);
    if (!d.note) error(where, "needs a note");
  }
  const deferred = [...manifest.deferred].sort(
    (a, b) => SLICES.indexOf(a.slice) - SLICES.indexOf(b.slice) || a.id.localeCompare(b.id),
  );

  // Coverage
  for (const name of screens.keys()) {
    if (!owner.has(name) && !retiredScreens.has(name)) gaps.push(`screen ${name} (${screens.get(name)!.area}) is in no feature`);
  }
  for (const id of flowInputs.keys()) {
    if (!flowIds.has(id) && !retiredFlows.has(id)) gaps.push(`flow ${id} is not listed`);
  }

  const covered = [...screens.keys()].filter((name) => owner.has(name) || retiredScreens.has(name)).length;
  const listed = [...flowInputs.keys()].filter((id) => flowIds.has(id) || retiredFlows.has(id)).length;
  const manual = manifest.flows.filter((f) => f.kind === "manual").length;
  for (const line of errors) console.log(`error  ${line}`);
  for (const line of gaps) console.log(`gap    ${line}`);
  for (const d of deferred) console.log(`later  ${d.slice}: ${d.id}: ${d.note}`);
  console.log(
    `${MANIFEST}: ${manifest.features.length} features, ${stateIds.size} states; ` +
      `screens ${covered}/${screens.size}, maestro flows ${listed}/${flowInputs.size}, manual flows ${manual}; ` +
      `${errors.length} errors, ${gaps.length} gaps, ${deferred.length} deferred`,
  );
  return errors.length || (complete && (gaps.length || deferred.length)) ? 1 : 0;
};

// --- Draft --------------------------------------------------------------------------------

const featureId = (screen: Screen): string => screen.id;

/**
 * Manifest YAML as rn2native writes it: each `status` and `human` an inline map
 * (`status: { ios: pending, android: pending }`), the form `rn2native pr open` sets in place.
 */
export const manifestYaml = (value: unknown): string => {
  const doc = new Document(value);
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && (pair.key.value === "status" || pair.key.value === "human") && isMap(pair.value)) pair.value.flow = true;
    },
  });
  return doc.toString({ lineWidth: 0 });
};

const draft = (areas: string[], write = false): number => {
  const screens = loadScreens();
  const flowInputs = loadFlows(screens);
  const manifest = loadManifest();
  const known = [...new Set([...screens.values()].map((s) => s.area))].sort();
  const unknown = areas.filter((a) => !known.includes(a));
  if (unknown.length) {
    console.error(`Unknown area: ${unknown.join(", ")}. Areas: ${known.join(", ")}`);
    return 64;
  }
  const wanted = (area: string) => !areas.length || areas.includes(area);
  const owned = new Map<string, string>();
  for (const f of manifest.features) for (const name of f.screens ?? []) owned.set(name, f.feature);

  const features: Feature[] = [];
  for (const screen of screens.values()) {
    if (owned.has(screen.name) || !wanted(screen.area)) continue;
    const id = featureId(screen);
    owned.set(screen.name, id);
    features.push({
      feature: id,
      screens: [screen.name],
      rn_sources: [screen.dir],
      risk: "normal",
      states: [{ id: `${id}.default`, session: screen.session ?? "signed-in", fixture: NO_FIXTURE }],
      bug_parity: [],
      status: { ios: "pending", android: "pending" },
    });
  }

  const listed = new Set(manifest.flows.map((f) => f.id));
  const flows: Flow[] = [];
  for (const input of flowInputs.values()) {
    if (listed.has(input.id)) continue;
    const areasOfFlow = new Set(input.screens.map((name) => screens.get(name)!.area));
    if (areas.length && ![...areasOfFlow].some(wanted)) continue;
    flows.push({
      id: input.id,
      kind: "maestro",
      source: input.source,
      fixture: input.fixture,
      screens: input.screens,
      rn_guards: input.guards,
      requires: [...new Set(input.screens.map((name) => owned.get(name) ?? featureId(screens.get(name)!)))],
      guards: [],
      checks: [],
      human: { ios: "pending", android: "pending" },
    });
  }
  if (!write) {
    process.stdout.write(manifestYaml({ features, flows }));
    return 0;
  }
  // A project's first manifest: the drafted entries under the reference they were drafted from.
  if (exists(MANIFEST)) {
    console.error(`${MANIFEST} exists: draft prints entries to curate into it (without --write)`);
    return 4;
  }
  const pinned = execFileSync("git", ["ls-files", "--stage", "--", "reference/rn"], { cwd: ROOT, encoding: "utf8" }).split(/\s+/)[1] ?? "";
  const first: Manifest = { schema: SCHEMA, reference: `reference/rn@${pinned}`, features, flows, retired: [], deferred: [] };
  mkdirSync(join(ROOT, "docs"), { recursive: true });
  writeFileSync(join(ROOT, MANIFEST), manifestYaml(first));
  console.log(`${MANIFEST}: wrote ${features.length} features and ${flows.length} flows to curate`);
  return 0;
};

// --- Main ---------------------------------------------------------------------------------

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "check") process.exit(check(args.includes("--complete")));
  if (command === "draft") process.exit(draft(args.filter((arg) => arg !== "--write"), args.includes("--write")));
  console.error("Usage: rn2native manifest check [--complete] | draft [<area> ...] [--write]");
  process.exit(64);
}
