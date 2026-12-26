// The RN app's identity: its display name, bundle id, application id, iOS workspace and scheme,
// Android build types and version. The native app ships as an update of the RN app, so it keeps
// these ids.

import { type Fact, type Question, RnTree } from "./tree.ts";
import { dirname, join } from "node:path";
import { dotted, load, type Node, type SourceFile, walk } from "./ast.ts";
import { type Value, declarations, evaluator } from "./values.ts";

export type IdentityFacts = {
  name?: Fact<string>;
  bundle_id?: Fact<string>;
  application_id?: Fact<string>;
  ios_scheme?: Fact<string>;
  android_build_types?: Fact<string[]>;
  version?: Fact<string>;
};

type BuildConfiguration = { name: string; settings: Record<string, string> };

/** The XCBuildConfiguration blocks of a project.pbxproj, with their build settings. */
export const buildConfigurations = (pbxproj: string): BuildConfiguration[] =>
  pbxproj
    .split(/isa = XCBuildConfiguration;/)
    .slice(1)
    .map((chunk) => {
      const body = chunk.match(/buildSettings = \{([\s\S]*?)\n\s*\};/)?.[1] ?? "";
      const settings: Record<string, string> = {};
      for (const m of body.matchAll(/^\s*([A-Z_][A-Z0-9_]*(?:\[[^\]]*\])?) = ("(?:[^"\\]|\\.)*"|[^;\n]*);/gm)) settings[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
      return { name: chunk.match(/\bname = ("?)([^";]+)\1;/)?.[2] ?? "", settings };
    });

/** A build setting with $(VAR) and $(VAR:rfc1034identifier) resolved from the same configuration. */
export const resolveSetting = (value: string, settings: Record<string, string>): string =>
  value.replace(/\$[({]([A-Z_][A-Z0-9_]*)(?::([a-z0-9]+))?[)}]/g, (whole, name: string, modifier?: string) => {
    const raw = settings[name] ?? (name === "TARGET_NAME" ? settings.PRODUCT_NAME : undefined);
    if (raw === undefined || raw.includes("$")) return whole;
    return modifier === "rfc1034identifier" ? raw.replace(/[^A-Za-z0-9.-]/g, "-") : raw;
  });

/**
 * The configurations the store app is built with: Release, or where a project has several
 * (ReleaseProduction, ReleaseAdHoc, ReleaseDevelopment) the production one, else all of them.
 */
export const releaseConfigurations = (pbxproj: string): BuildConfiguration[] => {
  const all = buildConfigurations(pbxproj);
  const exact = all.filter((config) => config.name === "Release");
  if (exact.length) return exact;
  const release = all.filter((config) => /^release/i.test(config.name));
  const production = release.filter((config) => /^release[ _-]?(prod|production|store|appstore|live)$/i.test(config.name));
  return production.length ? production : release;
};

const EXTENSION = /Tests?|Extension|Widget|Notification|Intents|Clip|LiveActivity|ShareView/i;

/** The app target's Release configurations: test, extension and widget targets left out. */
const appConfigurations = (pbxproj: string): BuildConfiguration[] =>
  releaseConfigurations(pbxproj)
    .filter((config) => config.settings.PRODUCT_BUNDLE_IDENTIFIER)
    .filter((config) => !EXTENSION.test(`${config.settings.INFOPLIST_FILE ?? ""} ${config.settings.PRODUCT_NAME ?? ""} ${config.settings.PRODUCT_BUNDLE_IDENTIFIER}`));

/** The app target's Release bundle ids: test, extension and widget targets left out. */
export const appBundleIds = (pbxproj: string): string[] => {
  const ids = appConfigurations(pbxproj)
    .map((config) => resolveSetting(config.settings.PRODUCT_BUNDLE_IDENTIFIER, config.settings))
    .filter((id) => id && id !== '""');
  const unique = [...new Set(ids)];
  // App extensions (a share extension, a widget) carry the app's id as a prefix: the app is the one id every other extends.
  const shortest = [...unique].sort((a, b) => a.length - b.length)[0];
  if (unique.length > 1 && !shortest.includes("$") && unique.every((id) => id === shortest || id.startsWith(`${shortest}.`))) return [shortest];
  return unique;
};

/** `key "value"`, `key = "value"` or `key("value")` in a Gradle file, Groovy or Kotlin. */
const gradleString = (gradle: string, key: string): string | undefined =>
  gradle.match(new RegExp(`\\b${key}\\s*(?:=\\s*|\\(\\s*)?["']([^"']+)["']`))?.[1];

/** The build types a Gradle file declares, beyond debug and release. */
export const gradleBuildTypes = (gradle: string): string[] => {
  const block = gradle.match(/buildTypes\s*\{([\s\S]*?)\n\s{4}\}/)?.[1] ?? "";
  const names = [...block.matchAll(/^\s{8}(?:create\(\s*"|getByName\(\s*"|named\(\s*")?([A-Za-z][A-Za-z0-9]*)"?\s*\)?\s*\{/gm)].map((m) => m[1]);
  return [...new Set(["debug", "release", ...names])];
};

/** Expo's app config: app.json's `expo` (or its top level). app.config.js/ts are read as text for literal values only. */
/** The app's Expo config: app.json (with or without its `expo` key), then app.config.* over it, read statically. */
const expoConfig = (tree: RnTree): { config: Record<string, any>; from: string } | null => {
  const json = tree.json<Record<string, any>>("app.json");
  const fromJson = json?.expo ?? (json && (json.slug || json.ios || json.android) ? json : null);
  for (const file of ["app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"]) {
    const source = load(tree, file);
    if (!source) continue;
    const dynamic = dynamicConfig(tree, source, fromJson ?? {});
    if (dynamic) return { config: { ...(fromJson ?? {}), ...dynamic, ios: { ...fromJson?.ios, ...dynamic.ios }, android: { ...fromJson?.android, ...dynamic.android } }, from: fromJson ? `app.json, ${file}` : file };
  }
  return fromJson ? { config: fromJson, from: "app.json" } : null;
};

/** What app.config.* exports: an object, or a function of `{ config }` returning one. */
const dynamicConfig = (tree: RnTree, source: SourceFile, base: Record<string, any>): Record<string, any> | null => {
  let exported: Node | undefined;
  for (const statement of source.ast.program?.body ?? []) {
    if (statement.type === "ExportDefaultDeclaration") exported = statement.declaration;
    if (statement.type === "ExpressionStatement" && statement.expression?.type === "AssignmentExpression" && dotted(statement.expression.left) === "module.exports") exported = statement.expression.right;
  }
  if (exported?.type === "Identifier") exported = declarations([source]).get(exported.name)?.node;
  let body: Node | undefined = exported;
  let bindings: Record<string, Value> = {};
  if (exported && ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(exported.type)) {
    const param = exported.params?.[0];
    // ({ config }) => …, or (context) => … reading context.config.
    if (param?.type === "ObjectPattern") for (const prop of param.properties ?? []) if (prop.key?.name === "config") bindings[prop.value?.name ?? "config"] = base as Value;
    if (param?.type === "Identifier") bindings[param.name] = { config: base } as Value;
    body = exported.body?.type === "BlockStatement" ? exported.body.body.find((s: Node) => s.type === "ReturnStatement")?.argument : exported.body;
  }
  if (!body) return null;
  // The config file, the function's own constants, and the local modules it imports (an env module).
  const own = exported?.body?.type === "BlockStatement" ? [{ ...source, ast: { program: { body: exported.body.body } } }] : [];
  const files = [...own, source, ...localImports(tree, source)];
  const value = evaluator(files, "android", { bindings, guessProperties: true }).evaluate(body) as Record<string, any> | undefined;
  // Expo accepts the config with or without an `expo` key.
  const config = value && typeof value === "object" && !Array.isArray(value) ? (value.expo && typeof value.expo === "object" ? value.expo : value) : null;
  return config;
};

/** The local files a config imports or requires (`require('./appVariantConfig.cjs')`), and theirs, a few deep. */
const localImports = (tree: RnTree, source: SourceFile, seen = new Set<string>([source.path])): SourceFile[] => {
  const specifiers: string[] = [];
  walk(source.ast, (node) => {
    const value = node.type === "ImportDeclaration" ? node.source?.value : node.type === "CallExpression" && node.callee?.name === "require" && node.arguments?.[0]?.type === "StringLiteral" ? node.arguments[0].value : null;
    if (typeof value === "string" && value.startsWith(".")) specifiers.push(value);
  });
  return specifiers.flatMap((specifier) => {
      const base = join(dirname(source.path), specifier);
      for (const candidate of [base, ...[".ts", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"].map((ext) => `${base}${ext}`)]) {
        if (seen.has(candidate)) return [];
        const file = /\.[cm]?[jt]s$/.test(candidate) ? load(tree, candidate) : null;
        if (file) {
          seen.add(candidate);
          return [file, ...(seen.size < 12 ? localImports(tree, file, seen) : [])];
        }
      }
      return [];
    });
};

export const detectIdentity = (tree: RnTree): { facts: IdentityFacts; questions: Question[] } => {
  const facts: IdentityFacts = {};
  const questions: Question[] = [];
  const expo = expoConfig(tree);
  const appJson = tree.json("app.json");

  const name = appJson?.displayName ?? expo?.config.name ?? appJson?.name;
  if (typeof name === "string") facts.name = { value: name, from: [expo?.from ?? "app.json"] };

  // iOS: the one workspace names the scheme; the project's Release configurations hold the bundle id.
  const workspaces = tree.list("ios").filter((entry) => entry.endsWith(".xcworkspace"));
  if (workspaces.length === 1) facts.ios_scheme = { value: workspaces[0].replace(/\.xcworkspace$/, ""), from: [`ios/${workspaces[0]}`] };
  else if (workspaces.length > 1) questions.push({ id: "ios-scheme", key: "rn_ios_scheme", message: `ios/ has several workspaces (${workspaces.join(", ")}): which one builds the app?` });
  const projects = tree.list("ios").filter((entry) => entry.endsWith(".xcodeproj") && !entry.startsWith("Pods"));
  const pbx = projects.length === 1 ? `ios/${projects[0]}/project.pbxproj` : null;
  const ids = pbx ? appBundleIds(tree.read(pbx) ?? "") : [];
  const expoBundle = expo?.config.ios?.bundleIdentifier;
  if (typeof expoBundle === "string") facts.bundle_id = { value: expoBundle, from: [expo!.from] };
  else if (ids.length === 1 && !ids[0].includes("$")) facts.bundle_id = { value: ids[0], from: [pbx!] };
  else if (ids.length) questions.push({ id: "bundle-id", key: "app.ios.bundle_id", message: `the app's Release bundle id isn't one plain value (${ids.join(", ")}): which one does the App Store app have?` });
  const version = releaseConfigurations(pbx ? (tree.read(pbx) ?? "") : "").find((config) => config.settings.MARKETING_VERSION)?.settings.MARKETING_VERSION;
  // A bare app's name: the app target's CFBundleDisplayName (or bundle name), resolved from its build settings.
  if (!facts.name && pbx && ids.length === 1) {
    const config = appConfigurations(tree.read(pbx) ?? "").find((c) => resolveSetting(c.settings.PRODUCT_BUNDLE_IDENTIFIER, c.settings) === ids[0]);
    const plistPath = config?.settings.INFOPLIST_FILE ? `ios/${resolveSetting(config.settings.INFOPLIST_FILE, { ...config.settings, SRCROOT: "" }).replace(/^\/+/, "")}` : null;
    const plist = plistPath ? (tree.read(plistPath) ?? "") : "";
    const raw = plist.match(/<key>CFBundleDisplayName<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? plist.match(/<key>CFBundleName<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? config?.settings.PRODUCT_NAME;
    const resolved = config && raw ? resolveSetting(raw, config.settings) : undefined;
    if (resolved && !resolved.includes("$")) facts.name = { value: resolved, from: [plistPath ?? pbx] };
  }

  // Android: app/build.gradle(.kts).
  const gradleFile = ["android/app/build.gradle.kts", "android/app/build.gradle"].find((file) => tree.exists(file));
  const gradle = gradleFile ? (tree.read(gradleFile) ?? "") : "";
  const expoPackage = expo?.config.android?.package;
  const applicationId = typeof expoPackage === "string" ? expoPackage : gradleString(gradle, "applicationId");
  if (applicationId) facts.application_id = { value: applicationId, from: [typeof expoPackage === "string" ? expo!.from : gradleFile!] };
  if (gradleFile) facts.android_build_types = { value: gradleBuildTypes(gradle), from: [gradleFile] };

  const versionName = expo?.config.version ?? gradleString(gradle, "versionName") ?? version;
  if (typeof versionName === "string") facts.version = { value: versionName, from: [expo?.config.version ? expo.from : gradleString(gradle, "versionName") ? gradleFile! : pbx!] };

  if (!facts.name) questions.push({ id: "app-name", key: "app.name", message: "no display name found (app.json name or displayName, or Expo's name): what's the app called?" });
  if (!facts.bundle_id && !questions.some((q) => q.id === "bundle-id")) questions.push({ id: "bundle-id", key: "app.ios.bundle_id", message: "no iOS bundle id found (Expo's ios.bundleIdentifier, or the Xcode project's Release configuration)" });
  if (!facts.application_id) questions.push({ id: "application-id", key: "app.android.application_id", message: "no Android application id found (Expo's android.package, or applicationId in android/app/build.gradle)" });
  return { facts, questions };
};
