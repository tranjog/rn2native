// The ported app's identity: its ids, the Xcode project and the Android namespace, from the "app"
// block of .rn2native/config.json. Everything rn2native builds, installs, generates or scaffolds
// takes these names from here.
//
//   "app": {
//     "name": "My App",
//     "ios": { "bundle_id": "com.example.app", "project": "ios/Example.xcodeproj", "scheme": "Example", "product": "Example" },
//     "android": { "application_id": "com.example.app", "namespace": "com.example" }
//   }
//
// `product` is the built .app's name (default: the scheme). The Android `namespace` is the root of
// the project's packages: <namespace>.core, <namespace>.designsystem, <namespace>.testing and
// <namespace>.feature.<feature>; the app module's own package is `app_package` (default: the
// application id).

import { existsSync, readFileSync } from "node:fs";

import { configFile } from "./home.ts";

export type AppIdentity = {
  /** The name the system shows for the app (an ANR dialog's "<name> isn't responding"). */
  name: string;
  /** The prefix of the generated code's names (<prefix>Strings, <prefix>Color…). Default: `name` in PascalCase. */
  code_prefix?: string;
  ios: { bundle_id: string; project: string; scheme: string; product?: string };
  android: { application_id: string; namespace: string; app_package?: string };
};

export class AppUnset extends Error {}

const PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/** The "app" block, checked: a missing or malformed one throws AppUnset, naming what to set. */
export const appIdentity = (path = configFile("config.json")): AppIdentity => {
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { app?: AppIdentity }).app : undefined;
  const missing = [
    ["app.name", raw?.name],
    ["app.ios.bundle_id", raw?.ios?.bundle_id],
    ["app.ios.project", raw?.ios?.project],
    ["app.ios.scheme", raw?.ios?.scheme],
    ["app.android.application_id", raw?.android?.application_id],
    ["app.android.namespace", raw?.android?.namespace],
  ].filter(([, value]) => !value).map(([key]) => key);
  if (!raw || missing.length) throw new AppUnset(`.rn2native/config.json lacks ${missing.join(", ") || "app"} (docs/configuration.md)`);
  if (!PACKAGE.test(raw.android.namespace)) throw new AppUnset(`app.android.namespace "${raw.android.namespace}" isn't a package name like com.example`);
  return raw;
};

const PREFIX = /^[A-Z][A-Za-z0-9]*$/;

/** The generated names' prefix: `code_prefix`, else the app's name in PascalCase ("My App" → MyApp). */
export const codePrefix = (app = appIdentity()): string => {
  const prefix =
    app.code_prefix ??
    app.name
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((word) => word[0].toUpperCase() + word.slice(1))
      .join("");
  if (!PREFIX.test(prefix)) throw new AppUnset(`app.code_prefix "${prefix}" must start with an upper-case letter and hold only letters and digits (set app.code_prefix)`);
  return prefix;
};

/** The prefix as a resource-name part: MyApp → my_app. */
export const resourcePrefix = (prefix = codePrefix()) =>
  prefix
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();

export const appIds = (app = appIdentity()) => ({ ios: app.ios.bundle_id, android: app.android.application_id });

/** The built .app's name: `product`, else the scheme. */
export const iosProduct = (app = appIdentity()) => app.ios.product ?? app.ios.scheme;

/** A package under the namespace: androidPackage("core.generated") → com.example.core.generated. */
export const androidPackage = (part: string, app = appIdentity()) => `${app.android.namespace}.${part}`;

/** The app module's own package. */
export const androidAppPackage = (app = appIdentity()) => app.android.app_package ?? app.android.application_id;

/** A package as a source directory: com.example.core → com/example/core. */
export const packagePath = (pkg: string) => pkg.replaceAll(".", "/");

/**
 * The "secrets" block: `prefix` names the injected values (APP_<KEY> in the environment and
 * Secrets.xcconfig, app.<key> as a Gradle property; default APP), and `rn_values` is the file in
 * the RN checkout that holds the public values the RN app ships with (no default: `rn2native config
 * secrets` needs it).
 */
export type SecretsSettings = { prefix: string; rn_values?: string };

export const secretsSettings = (path = configFile("config.json")): SecretsSettings => {
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { secrets?: Partial<SecretsSettings> }).secrets : undefined;
  const prefix = raw?.prefix ?? "APP";
  if (!/^[A-Z][A-Z0-9]*$/.test(prefix)) throw new AppUnset(`secrets.prefix "${prefix}" must be upper-case letters and digits, like APP`);
  return { prefix, rn_values: raw?.rn_values };
};

/** An injected key's environment and xcconfig name: payments_sdk_key → APP_PAYMENTS_SDK_KEY. */
export const injectedEnvName = (key: string, prefix = secretsSettings().prefix) => `${prefix}_${key.toUpperCase()}`;

/** An injected key's Gradle property: payments_sdk_key → app.payments_sdk_key. */
export const injectedGradleName = (key: string, prefix = secretsSettings().prefix) => `${prefix.toLowerCase()}.${key}`;

/**
 * The "data" block: how the app talks to its backend (docs/data-layer.md).
 *
 *   "data": { "api": "rest", "android_module": ":data" }
 *   "data": { "api": "graphql", "android_module": ":graphql",
 *             "graphql": { "ios_codegen_config": "ios/apollo-codegen-config.json", "ios_output": "ios/Modules/Sources/APIGraphQL" } }
 *
 * `api` is rest, graphql or both (default rest). `android_module` is the Gradle module every
 * feature depends on for its data (default :data). With GraphQL, rn2native gen runs Apollo iOS
 * codegen from `ios_codegen_config` into `ios_output`, which is then generated code: never edited,
 * linted or reviewed.
 */
export type DataSettings = {
  api: "rest" | "graphql" | "both";
  android_module: string;
  graphql?: { ios_codegen_config: string; ios_output: string; apollo_version?: string };
};

export const dataSettings = (path = configFile("config.json")): DataSettings => {
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { data?: Partial<DataSettings> }).data : undefined;
  const api = raw?.api ?? "rest";
  if (!["rest", "graphql", "both"].includes(api)) throw new AppUnset(`data.api "${api}" must be rest, graphql or both`);
  const android_module = raw?.android_module ?? ":data";
  if (!/^(:[a-z][a-z0-9-]*)+$/.test(android_module)) throw new AppUnset(`data.android_module "${android_module}" isn't a Gradle module path like :data`);
  if (api !== "rest" && !(raw?.graphql?.ios_codegen_config && raw.graphql.ios_output))
    throw new AppUnset(`data.api is ${api}: set data.graphql.ios_codegen_config and data.graphql.ios_output (docs/data-layer.md)`);
  return { api, android_module, graphql: api === "rest" ? undefined : raw!.graphql };
};

export const usesGraphql = (data = dataSettings()) => data.api !== "rest";

/** Paths rn2native generates from the data layer's own sources: Apollo's iOS output with GraphQL. */
export const generatedDataPaths = (data = dataSettings()): RegExp[] =>
  data.graphql ? [new RegExp(`^${data.graphql.ios_output.replace(/\/+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`)] : [];

export const RN_REFERENCE = "reference/rn";

/**
 * Where the RN app sits in the RN repository pinned at reference/rn: "rn_app_dir" in
 * .rn2native/config.json, for an app in a subfolder (a monorepo, a starter kit). Default: the top.
 */
export const rnAppDir = (path = configFile("config.json")): string => {
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { rn_app_dir?: string }).rn_app_dir : undefined;
  const dir = (raw ?? "").replace(/^\.(\/|$)/, "").replace(/\/+$/, "");
  if (dir.startsWith("/") || dir.split("/").includes("..")) throw new AppUnset(`rn_app_dir "${raw}" must be a folder inside the RN repository`);
  return dir;
};

/** The RN app's own folder, relative to the project: reference/rn, or reference/rn/<rn_app_dir>. */
export const rnAppPath = (dir = rnAppDir()) => (dir ? `${RN_REFERENCE}/${dir}` : RN_REFERENCE);
