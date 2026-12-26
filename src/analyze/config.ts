// The configuration an analysis proposes, merged under the project's own: a key the project set is
// never changed; where the analysis found something else, it's reported.

import { type Analysis, dataApi, sourceDirs } from "./index.ts";
import { endpointName } from "./stack.ts";
import { RnTree } from "./tree.ts";
import { join } from "node:path";

type Json = Record<string, any>;

/** "My Shop App" → MyShopApp. */
const pascal = (name: string) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");

const PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/** What the analysis says the config should hold. `projectRoot` is where .rn2native/ lives. */
export const proposedConfig = (analysis: Analysis, projectRoot: string): Json => {
  const id = analysis.identity;
  const proposal: Json = { schema: "rn2native-config/1" };
  const name = id.name?.value;
  const prefix = name ? pascal(name) : undefined;
  const app: Json = {};
  if (name) app.name = name;
  const ios: Json = {};
  if (id.bundle_id) ios.bundle_id = id.bundle_id.value;
  // The native app's own Xcode project, which rn2native creates: named after the app.
  if (prefix && /^[A-Z]/.test(prefix)) Object.assign(ios, { project: `ios/${prefix}.xcodeproj`, scheme: prefix });
  if (Object.keys(ios).length) app.ios = ios;
  if (id.application_id) {
    const applicationId = id.application_id.value.toLowerCase();
    app.android = { application_id: id.application_id.value, ...(PACKAGE.test(applicationId) ? { namespace: applicationId } : {}) };
  }
  if (Object.keys(app).length) proposal.app = app;
  proposal.rn_checkout = analysis.rn_root;
  if (id.ios_scheme) proposal.rn_ios_scheme = id.ios_scheme.value;
  if (analysis.stack.storage.value) proposal.rn_storage = analysis.stack.storage.value;
  const api = dataApi(analysis.stack.data);
  proposal.data = { api, ...(api !== "rest" ? { graphql: { ios_codegen_config: "ios/apollo-codegen-config.json", ios_output: "ios/Modules/Sources/APIGraphQL" } } : {}) };
  const launch = analysis.navigation?.launch ?? {};
  if (launch["signed-in"] || launch["signed-out"])
    proposal.launch = Object.fromEntries(
      Object.entries(launch).map(([session, fact]) => [session, { screen: fact!.value.screen, ...(fact!.value.test_id ? { test_id: fact!.value.test_id } : {}) }]),
    );
  if (analysis.navigation?.screen_test_id) proposal.screen_test_id = analysis.navigation.screen_test_id.value;
  // Session keys in the key-value store: fixtures hold placeholders, and seeding keeps the device's value.
  const keys = (analysis.stack.code?.session_keys ?? []).filter((k) => k.store === "kv");
  if (keys.length) proposal.parity = { fixtures: { keep_from_device: Object.fromEntries(keys.map((k) => [k.key, `<redacted-${k.key}>`])) } };
  const dirs = sourceDirs(new RnTree(join(projectRoot, analysis.rn_root)));
  const sources: Json = {};
  if (dirs.length) sources.source_dirs = dirs;
  const content = analysis.content;
  if (content?.theme) sources.theme = content.theme.value;
  if (content?.assets) sources.assets = content.assets.value;
  if (content?.strings_exclude) sources.strings = { exclude: content.strings_exclude.value };
  // The i18n library's base locale module: English when there is one, else the first.
  const modules = (content?.i18n?.value.files ?? []).filter((file) => /\.([jt]sx?|json)$/.test(file));
  const base = modules.find((file) => /(^|\/)en([-_][A-Za-z]+)?(\/[a-z]+)?\.([jt]sx?|json)$/.test(file)) ?? modules[0];
  if (base) sources.strings = { ...(sources.strings as object), locale: base };
  if (content?.config) sources.config = content.config.value;
  if (Object.keys(sources).length) proposal.rn_sources = sources;
  return proposal;
};

export type Merge = { config: Json; added: string[]; differs: Array<{ key: string; configured: unknown; detected: unknown }> };

/** `proposal` under `existing`: keys `existing` lacks are added; differing leaves are reported, not changed. */
export const mergeConfig = (existing: Json, proposal: Json, path = ""): Merge => {
  const config: Json = { ...existing };
  const added: string[] = [];
  const differs: Merge["differs"] = [];
  for (const [key, value] of Object.entries(proposal)) {
    const at = path ? `${path}.${key}` : key;
    const current = existing[key];
    if (current === undefined) {
      config[key] = value;
      added.push(at);
    } else if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object" && !Array.isArray(current)) {
      const inner = mergeConfig(current, value, at);
      config[key] = inner.config;
      added.push(...inner.added);
      differs.push(...inner.differs);
    } else if (JSON.stringify(current) !== JSON.stringify(value) && key !== "schema") differs.push({ key: at, configured: current, detected: value });
  }
  return { config, added, differs };
};

/** shared/api/endpoints.json for the REST endpoints the app calls, each named (docs/data-layer.md); null with none. */
export const proposedEndpoints = (analysis: Analysis): { endpoints: Array<{ name: string; method: string; path: string }> } | null => {
  const found = analysis.stack.code?.endpoints ?? [];
  if (!found.length) return null;
  const used = new Map<string, number>();
  const endpoints = found.map(({ method, path }) => {
    const base = endpointName(method, path);
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    return { name: count === 1 ? base : `${base}${count}`, method, path };
  });
  return { endpoints };
};
