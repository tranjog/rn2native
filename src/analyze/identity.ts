// The RN app's identity: its display name, bundle id, application id, iOS workspace and scheme,
// Android build types and version. The native app ships as an update of the RN app, so it keeps
// these ids.

import { type Fact, type Question, RnTree } from "./tree.ts";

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

/** The app target's Release bundle ids: test, extension and widget targets left out. */
export const appBundleIds = (pbxproj: string): string[] => {
  const ids = buildConfigurations(pbxproj)
    .filter((config) => config.name === "Release" && config.settings.PRODUCT_BUNDLE_IDENTIFIER)
    .filter((config) => !/Tests?|Extension|Widget|Notification|Intents|Clip/i.test(`${config.settings.INFOPLIST_FILE ?? ""} ${config.settings.PRODUCT_NAME ?? ""}`))
    .map((config) => resolveSetting(config.settings.PRODUCT_BUNDLE_IDENTIFIER, config.settings));
  return [...new Set(ids)];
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
const expoConfig = (tree: RnTree): { config: Record<string, any>; from: string } | null => {
  const json = tree.json("app.json");
  if (json?.expo) return { config: json.expo, from: "app.json" };
  for (const file of ["app.config.ts", "app.config.js"]) {
    const text = tree.read(file);
    if (text === null) continue;
    const literal = (key: string) => text.match(new RegExp(`\\b${key}\\s*:\\s*["']([^"']+)["']`))?.[1];
    return { config: { name: literal("name"), ios: { bundleIdentifier: literal("bundleIdentifier") }, android: { package: literal("package") }, version: literal("version") }, from: file };
  }
  return null;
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
  const version = buildConfigurations(pbx ? (tree.read(pbx) ?? "") : "").find((config) => config.name === "Release" && config.settings.MARKETING_VERSION)?.settings.MARKETING_VERSION;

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
