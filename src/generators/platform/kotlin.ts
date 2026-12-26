import { androidPackage, codePrefix, injectedEnvName, resourcePrefix } from "../../app.ts";
import { camel, HEADER, kotlinName, kotlinString, pascal, placeholders, readShared, unique } from "./names.ts";
import {
  type AssetManifest,
  type Config,
  listItemsByGroup,
  type Strings,
  type NativeTestIds,
  type TestIds,
  type Tokens,
  withNativeIds,
} from "./shared-types.ts";

const CORE = "android/core/src/main";
const DESIGN = "android/designsystem/src/main";
// The project's packages (.rn2native/config.json "app"), read when generating.
const corePkg = () => androidPackage("core.generated");
const designPkg = () => androidPackage("designsystem.generated");

const file = (pkg: string, lines: string[]): Buffer =>
  Buffer.from(`// ${HEADER}\npackage ${pkg}\n\n${lines.join("\n")}\n`);

const testTags = (): Buffer => {
  const ids = withNativeIds(readShared<TestIds>("test-ids/test-ids.json"), readShared<NativeTestIds>("test-ids/native-test-ids.json"));
  const items = listItemsByGroup(ids);
  const groups = [...new Set([...Object.keys(ids.ids), ...items.keys()])].sort();
  const lines = ["/** Test tags shared with the RN reference and the Maestro flows (exposed as resource IDs). */", "object TestTags {"];
  for (const group of groups) {
    lines.push(`    object ${pascal(group)} {`);
    const members: [string, string][] = [
      ...Object.entries(ids.ids[group] ?? {}).map(([key, id]): [string, string] => [
        camel(key),
        `        const val ${kotlinName(camel(key))} = ${kotlinString(id)}`,
      ]),
      ...(items.get(group) ?? []).map(([base, prefix]): [string, string] => [
        `${camel(base)}Item`,
        `        fun ${camel(base)}Item(contentId: String): String = ${kotlinString(prefix)} + contentId`,
      ]),
    ];
    lines.push(...unique(members, `TestTags.${group}`).map(([, line]) => line).sort());
    lines.push("    }");
  }
  lines.push("}");
  return file(corePkg(), lines);
};

const appConfig = (): Buffer => {
  const config = readShared<Config>("config/production.json");
  const lines = [
    `import ${androidPackage("core.BuildConfig")}`,
    "",
    "/** Production configuration. Injected values come from Gradle properties or the environment (android/core/build.gradle.kts). */",
    "object AppConfig {",
  ];
  for (const [key, value] of Object.entries(config.values).sort()) {
    const literal = typeof value === "number" ? String(value) : kotlinString(value);
    lines.push(`    const val ${kotlinName(camel(key))} = ${literal}`);
  }
  for (const key of [...config.injected].sort()) {
    lines.push(`    val ${camel(key)}: String get() = BuildConfig.${injectedEnvName(key)}`);
  }
  lines.push("}");
  return file(corePkg(), lines);
};

const xmlText = (value: string, formatted: boolean): string => {
  let text = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
  if (/^[@?]/.test(text)) text = `\\${text}`;
  if (formatted) text = text.replace(/%/g, "%%").replace(/\{(\d+)\}/g, (_, n) => `%${Number(n) + 1}$s`);
  return text;
};

/** `group.key` → `group_key`; R.string names must be `[a-z0-9_]`. */
export const androidStringName = (key: string): string => key.replace(/\./g, "_");

const strings = (): Buffer => {
  const { strings: all } = readShared<Strings>("strings/en.json");
  const entries = unique(
    Object.entries(all).map(([key, { value }]): [string, string] => [androidStringName(key), value]),
    "strings.xml",
  ).sort(([a], [b]) => a.localeCompare(b));
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', `<!-- ${HEADER} -->`, "<resources>"];
  for (const [name, value] of entries) {
    const formatted = placeholders(value).length > 0;
    const attr = !formatted && value.includes("%") ? ' formatted="false"' : "";
    lines.push(`    <string name="${name}"${attr}>${xmlText(value, formatted)}</string>`);
  }
  lines.push("</resources>");
  return Buffer.from(`${lines.join("\n")}\n`);
};

/**
 * The same copy as <prefix>_strings.xml, by R.string id, for `EnglishStrings` (core's AppStrings.kt):
 * code that resolves copy where there are no Android resources (JVM tests) gets what
 * `Resources.getString` would. Formatted entries hold the same `%1$s` format the XML does.
 */
const englishStrings = (): Buffer => {
  const { strings: all } = readShared<Strings>("strings/en.json");
  const entries = unique(
    Object.entries(all).map(([key, { value }]): [string, string] => [androidStringName(key), value]),
    "EnglishCopy",
  ).sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    `import ${androidPackage("core.R")}`,
    "",
    `/** \`shared/strings/en.json\` by \`R.string\` id, as \`${stringsXml()}\` resolves it. */`,
    "internal object EnglishCopy {",
    "    val byId: Map<Int, String> by lazy {",
    "        mapOf(",
  ];
  for (const [name, value] of entries) {
    const format = placeholders(value).length > 0
      ? value.replace(/%/g, "%%").replace(/\{(\d+)\}/g, (_, n) => `%${Number(n) + 1}$s`)
      : value;
    lines.push(`            R.string.${name} to ${kotlinString(format)},`);
  }
  lines.push("        )", "    }", "}");
  return file(corePkg(), lines);
};

const tokens = (): Buffer => {
  const design = readShared<Tokens>("design/tokens.json");
  const fonts = new Set(
    Object.entries(readShared<AssetManifest>("assets/manifest.json").assets)
      .filter(([, asset]) => asset.kind === "fonts")
      .map(([key]) => key),
  );
  const hex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  const lines = [
    "import androidx.compose.ui.graphics.Color",
    "import androidx.compose.ui.text.font.Font",
    "import androidx.compose.ui.text.font.FontFamily",
    `import ${androidPackage("designsystem.R")}`,
    "",
    "/** Colors from the RN theme (shared/design/tokens.json). */",
    `object ${codePrefix()}Colors {`,
  ];
  for (const [name, { r, g, b, a }] of Object.entries(design.colors).sort()) {
    lines.push(`    val ${kotlinName(camel(name))} = Color(0x${hex(Math.round(a * 255))}${hex(r)}${hex(g)}${hex(b)})`);
  }
  lines.push("}", "", "/** The RN font roles (shared/design/tokens.json). */", `object ${codePrefix()}Fonts {`);
  for (const [role, name] of Object.entries(design.fonts).sort()) {
    const resource = name.toLowerCase().replace(/-/g, "_");
    if (!fonts.has(resource)) throw new Error(`tokens: font ${name} has no asset ${resource}`);
    lines.push(`    val ${kotlinName(camel(role))} = FontFamily(Font(R.font.${resource}))`);
  }
  lines.push("}", "", `object ${codePrefix()}Sizing {`);
  for (const [name, value] of Object.entries(design.sizing).sort()) {
    lines.push(`    const val ${kotlinName(camel(name))} = ${value}`);
  }
  lines.push("}");
  return file(designPkg(), lines);
};

/** The generated string resources' file: <prefix>_strings.xml, so it can't clash with the app's own strings.xml. */
const stringsXml = () => `${resourcePrefix()}_strings.xml`;

const kotlinDir = (main: string, pkg: string) => `${main}/kotlin/${pkg.replace(/\./g, "/")}`;

export const kotlin = {
  // A getter: the packages come from the project's config, read when the generator runs.
  get owns() {
    return [kotlinDir(CORE, corePkg()), `${CORE}/res/values/${stringsXml()}`, kotlinDir(DESIGN, designPkg())];
  },
  generate: (): Map<string, Buffer> =>
    new Map([
      [`${kotlinDir(CORE, corePkg())}/TestTags.kt`, testTags()],
      [`${kotlinDir(CORE, corePkg())}/AppConfig.kt`, appConfig()],
      [`${kotlinDir(CORE, corePkg())}/EnglishCopy.kt`, englishStrings()],
      [`${CORE}/res/values/${stringsXml()}`, strings()],
      [`${kotlinDir(DESIGN, designPkg())}/Tokens.kt`, tokens()],
    ]),
};
