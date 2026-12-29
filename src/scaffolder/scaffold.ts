// rn2native scaffold: creates feature modules from templates (#5). `rn2native scaffold list|apply`
// (tooling-contract.md §2) runs this; `rn2native scaffold verify` builds and tests the result.
//
//   rn2native scaffold list
//   rn2native scaffold apply <template> <feature> --platform ios|android|both
//
// <feature> is a docs/parity-manifest.yaml feature id, such as timeline.index. Prints one rn2native-result/1
// object: data.write[] lists every path created or changed, data.manual_steps[] what's left.
// Exit 0 PASS, 4 BLOCKED (the module exists), 64 usage (INVALID status).

import { androidAppPackage, appIdentity, codePrefix, dataSettings, packagePath } from "../app.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { ROOT, TOOL } from "../home.ts";
import { camel, kotlinName, swiftName } from "../generators/platform/names.ts";

const TEMPLATES = join(TOOL, "templates");
export const PACKAGE_SWIFT = "ios/Modules/Package.swift";
export const MARKER = "// port-scaffold: features";
/** Where the app shell looks up which feature draws a route. */
export const REGISTRY: Record<Platform, string> = {
  ios: "ios/Modules/Sources/AppShell/FeatureRegistry.swift",
  // The app module's package (.rn2native/config.json "app"), read when used.
  get android() {
    return `android/app/src/main/kotlin/${packagePath(androidAppPackage())}/shell/FeatureRegistry.kt`;
  },
};
export const IMPORTS = "// port-scaffold: imports";
export const ROUTES = "// port-scaffold: routes";

export type Platform = "ios" | "android";

export const TEMPLATE_INFO: Record<string, string> = {
  feature:
    "A screen feature: model/ViewModel with send(Action) and state, a stateless screen, behavior tests and host-side snapshots",
};

/**
 * timeline.index → TimelineIndex, timeline-index, timelineindex, and the project's Android namespace as a
 * package (__namespace__, com.example) and a path (__namespace_path__, com/example). The namespace
 * comes from .rn2native/config.json "app" unless given, as does __Prefix__, the generated and core
 * code's name prefix (app.code_prefix: MyAppColor, MyAppClock, MyAppTestSupport).
 */
export const names = (feature: string, namespace = appIdentity().android.namespace, dataModule = dataSettings().android_module, prefix = codePrefix()) => {
  const parts = feature.split(/[.-]/);
  return {
    __feature__: feature,
    __Name__: parts.map((part) => part[0].toUpperCase() + part.slice(1)).join(""),
    __module__: parts.join("-"),
    __package__: parts.join(""),
    // Before __namespace__: substitution replaces keys in order, and this one contains that one.
    __namespace_path__: namespace.replaceAll(".", "/"),
    __namespace__: namespace,
    // The Gradle module features take their data from (config "data.android_module").
    __data_module__: dataModule,
    __Prefix__: prefix,
    ...backgrounds(prefix, namespace),
  };
};

/**
 * The color a new screen fills itself with: the RN theme's background token (shared/design/tokens.json),
 * else the shortest token named for a background (backgroundPrimary, bg, canvas). A theme without one
 * gets a clear background, which always builds; the port gives the screen its real one.
 */
export const backgroundToken = (colors: string[]): string | null => {
  const exact = colors.find((name) => /^(background|bg)$/i.test(camel(name)));
  if (exact) return exact;
  const named = colors.filter((name) => /background|(^|[^a-z])bg|canvas/i.test(name.replace(/([a-z])([A-Z])/g, "$1_$2")) && !/error|warn|danger|success|modal|switch|disabled|splash/i.test(name));
  return named.sort((a, b) => a.length - b.length || a.localeCompare(b))[0] ?? null;
};

/** A line a placeholder empties: removed with its newline, so no blank line is left (ktlint's import order). */
const DROP_LINE = "__rn2native_drop_line__";

export const backgrounds = (prefix: string, namespace: string, root = ROOT) => {
  const file = join(root, "shared/design/tokens.json");
  const colors = existsSync(file) ? Object.keys((JSON.parse(readFileSync(file, "utf8")) as { colors?: Record<string, unknown> }).colors ?? {}) : [];
  const token = backgroundToken(colors);
  return {
    __SwiftBackground__: token ? `${prefix}Color.${swiftName(camel(token))}` : "Color.clear",
    __KotlinBackground__: token ? `${prefix}Colors.${kotlinName(camel(token))}` : "androidx.compose.ui.graphics.Color.Transparent",
    __KotlinBackgroundImport__: token ? `import ${namespace}.designsystem.generated.${prefix}Colors` : DROP_LINE,
  };
};

export const FEATURE_ID = /^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)+$/;

export const substitute = (text: string, values: Record<string, string>) =>
  Object.entries(values)
    .reduce((out, [key, value]) => out.replaceAll(key, value), text)
    .replace(new RegExp(`^${DROP_LINE}\\n`, "gm"), "");

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

/** The template's files for one platform: source path → repo-relative destination. */
export const plan = (template: string, platform: Platform, feature: string): Array<[string, string]> => {
  const dir = join(TEMPLATES, template, platform);
  const values = names(feature);
  return files(dir).map((source) => [source, substitute(relative(dir, source), values)]);
};

/** Adds `name` to the sorted `features` list in Package.swift. */
export const addSwiftFeature = (manifest: string, name: string): string => {
  const start = manifest.indexOf(MARKER);
  if (start < 0) throw new Error(`${PACKAGE_SWIFT} has no "${MARKER}" line`);
  const end = manifest.indexOf("]", start);
  const existing = [...manifest.slice(start, end).matchAll(/"(\w+)"/g)].map((match) => match[1]);
  const entries = [...new Set([...existing, name])].sort();
  // swift-format: a trailing comma only when the list has more than one entry.
  const list = entries.map((entry) => `    "${entry}"${entries.length > 1 ? "," : ""}\n`).join("");
  return `${manifest.slice(0, start)}${MARKER}\n${list}${manifest.slice(end)}`;
};

/** The RN routes of a feature's screens: manifest `screens` → shared/test-ids `screens[].routes`. */
export const featureRoutes = (feature: string, root = ROOT): string[] => {
  // No YAML parser: rn2native ci scaffolds in .worktrees/ci, which has no tooling packages. `screens` is a flow list on
  // one line of the feature's entry (rn2native manifest check keeps it so).
  if (!existsSync(join(root, "docs/parity-manifest.yaml"))) return [];
  const manifest = readFileSync(join(root, "docs/parity-manifest.yaml"), "utf8");
  const start = manifest.indexOf(`\n  - feature: ${feature}\n`);
  const entry = start < 0 ? "" : manifest.slice(start + 1).split(/\n  - /)[0];
  // `screens: [A, B]` on one line, or a block list (`screens:` then `- A` lines), as a YAML writer leaves it.
  const inline = entry.match(/^ {4}screens: \[([^\]]*)\]$/m)?.[1];
  const block = entry.match(/^ {4}screens:\n((?: {6}- .+\n?)+)/m)?.[1];
  const screens = (inline !== undefined ? inline.split(",") : (block ?? "").split("\n").map((line) => line.replace(/^ {6}- /, ""))).map((name) => name.trim()).filter(Boolean);
  const ids = JSON.parse(readFileSync(join(root, "shared/test-ids/test-ids.json"), "utf8")) as { screens: Record<string, { routes?: string[] }> };
  return [...new Set(screens.flatMap((screen) => ids.screens[screen]?.routes ?? []))].sort();
};

/** Adds an import and a case for `routes` to a FeatureRegistry, under its marker lines. */
export const addRoutes = (registry: string, platform: Platform, values: ReturnType<typeof names>, routes: string[]): string => {
  const [importLine, caseLines] =
    platform === "ios"
      ? [`import ${values.__Name__}Feature`, `        case ${routes.map((r) => `"${r}"`).join(", ")}:\n            return AnyView(${values.__Name__}View(environment: environment))`]
      : [
          `import ${values.__namespace__}.feature.${values.__package__}.${values.__Name__}Route`,
          `            ${routes.map((r) => `"${r}"`).join(", ")} -> { environment -> ${values.__Name__}Route(environment) }`,
        ];
  return addEntries(registry, platform, [importLine], [caseLines]);
};

/**
 * Adds imports and cases (each a whole `case`/`when` branch, first line to last) to a FeatureRegistry,
 * in the form the platform's formatter leaves: `addRoutes` for one feature, `rn2native feature sync` for the
 * features one side of a merge added.
 */
export const addEntries = (registry: string, platform: Platform, importLines: string[], caseBlocks: string[]): string => {
  if (!registry.includes(IMPORTS) || !registry.includes(ROUTES)) throw new Error(`${REGISTRY[platform]} has no "${IMPORTS}" or "${ROUTES}" line`);
  if (platform === "android") {
    // ktlint wants one sorted import list with no comment inside it, so the import joins the whole
    // list above the marker. The marker comment makes the first `when` branch multiline, so every
    // branch is followed by a blank line (standard:blank-line-between-when-conditions).
    const block = registry.match(new RegExp(`(?:^import [^\\n]+\\n)*${IMPORTS}\\n`, "m"))![0];
    const sorted = [...new Set([...block.split("\n").filter((line) => line.startsWith("import ")), ...importLines])].sort();
    const withImports = registry.replace(block, `${sorted.join("\n")}\n${IMPORTS}\n`);
    return caseBlocks.length ? withImports.replace(ROUTES, `${ROUTES}\n${caseBlocks.join("\n\n")}\n`) : withImports;
  }
  // swift-format sorts the whole import list and keeps the marker above it, so the scaffold writes
  // that form: the marker, then every import sorted (a port's diff never picks up a reorder).
  const block = registry.match(new RegExp(`(?:^(?:import [^\\n]+|${IMPORTS})\\n)+`, "m"))![0];
  const sorted = [...new Set([...block.split("\n").filter((line) => line.startsWith("import ")), ...importLines])].sort();
  const withImports = registry.replace(block, `${IMPORTS}\n${sorted.join("\n")}\n`);
  return caseBlocks.length ? withImports.replace(ROUTES, `${ROUTES}\n${caseBlocks.join("\n")}`) : withImports;
};

// A project with no manifest yet has no features in it.
export const inManifest = (feature: string) =>
  existsSync(join(ROOT, "docs/parity-manifest.yaml")) && readFileSync(join(ROOT, "docs/parity-manifest.yaml"), "utf8").includes(`\n  - feature: ${feature}\n`);

export type ScaffoldOutcome =
  | { status: "PASS"; data: Record<string, unknown> }
  | { status: "BLOCKED" | "INVALID"; failures: Array<{ id: string; message: string }> };

export const listTemplates = () =>
  readdirSync(TEMPLATES)
    .filter((name) => statSync(join(TEMPLATES, name)).isDirectory())
    .map((id) => ({ id, platforms: readdirSync(join(TEMPLATES, id)).sort(), description: TEMPLATE_INFO[id] ?? "" }));

/**
 * Writes the template's files for `platforms` and registers the iOS target. Refuses if any file exists.
 * `routes` stands in for the manifest's, for a feature the manifest doesn't have: `rn2native ci` scaffolds
 * one with routes so lint and the builds cover the registry code.
 */
export const apply = (template: string, feature: string, platforms: Platform[], routes = featureRoutes(feature)): ScaffoldOutcome => {
  if (!existsSync(join(TEMPLATES, template))) return { status: "INVALID", failures: [{ id: "template-unknown", message: `no template "${template}" (rn2native scaffold list)` }] };
  if (!FEATURE_ID.test(feature)) return { status: "INVALID", failures: [{ id: "feature-id", message: `"${feature}" is not a feature id like timeline.index` }] };
  const values = names(feature);
  const work = platforms.map((platform) => ({ platform, files: plan(template, platform, feature) }));
  const existing = work.flatMap((w) => w.files.map(([, destination]) => destination)).filter((path) => existsSync(join(ROOT, path)));
  if (existing.length) return { status: "BLOCKED", failures: existing.map((path) => ({ id: "exists", message: path })) };

  // Check the registries before writing anything, so a failure leaves no half-made module.
  if (routes.length) for (const { platform } of work) addRoutes(readFileSync(join(ROOT, REGISTRY[platform]), "utf8"), platform, values, routes);

  const write: string[] = [];
  const manual: string[] = [];
  for (const { platform, files: pairs } of work) {
    for (const [source, destination] of pairs) {
      mkdirSync(dirname(join(ROOT, destination)), { recursive: true });
      writeFileSync(join(ROOT, destination), substitute(readFileSync(source, "utf8"), values));
      write.push(destination);
    }
    if (platform === "ios") {
      const path = join(ROOT, PACKAGE_SWIFT);
      writeFileSync(path, addSwiftFeature(readFileSync(path, "utf8"), values.__Name__));
      write.push(PACKAGE_SWIFT);
    }
    // The app shell shows the feature's routes; a feature with no screen (app.*) has none.
    if (routes.length) {
      const path = join(ROOT, REGISTRY[platform]);
      writeFileSync(path, addRoutes(readFileSync(path, "utf8"), platform, values, routes));
      write.push(REGISTRY[platform]);
    }
  }
  // Android needs no settings change: settings.gradle.kts includes every android/feature/<name>,
  // and :app depends on each.
  return { status: "PASS", data: { template, feature, names: values, in_manifest: inManifest(feature), write, manual_steps: manual } };
};

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const print = (status: string, failures: object[], data: object, exit: number): never => {
    console.log(
      JSON.stringify({ schema: "rn2native-result/1", command: `scaffold ${command ?? ""}`.trim(), status, failures, failures_total: failures.length, artifacts: null, data }, null, 2),
    );
    process.exit(exit);
  };
  const usage = "rn2native scaffold list | apply <template> <feature> --platform ios|android|both [--routes <a,b> (a feature not in the manifest; rn2native ci)]";

  if (command === "list") print("PASS", [], { templates: listTemplates() }, 0);

  const [template, feature, ...rest] = args;
  const option = (name: string) => (rest.indexOf(name) >= 0 ? rest[rest.indexOf(name) + 1] : undefined);
  const platformArg = option("--platform");
  const routesArg = option("--routes");
  const platforms: Platform[] | null = platformArg === "both" ? ["ios", "android"] : platformArg === "ios" || platformArg === "android" ? [platformArg] : null;
  if (command !== "apply" || !platforms || rest.length !== (routesArg === undefined ? 2 : 4)) print("INVALID", [{ id: "usage", message: usage }], {}, 64);
  const routes = routesArg?.split(",").filter(Boolean);
  if (routes && (!routes.length || inManifest(feature))) print("INVALID", [{ id: "usage", message: `--routes is for a feature the manifest doesn't have; ${feature}'s come from its screens` }], {}, 64);
  const outcome = apply(template, feature, platforms!, routes);
  if (outcome.status === "PASS") print("PASS", [], outcome.data, 0);
  else print(outcome.status, outcome.failures, {}, outcome.status === "BLOCKED" ? 4 : 64);
}
