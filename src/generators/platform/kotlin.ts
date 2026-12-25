import { androidPackage, injectedEnvName } from "../../app.ts";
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
 * The same copy as mm_strings.xml, by R.string id, for `EnglishStrings` (core's AppStrings.kt):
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
    "/** `shared/strings/en.json` by `R.string` id, as `mm_strings.xml` resolves it. */",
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
    "/** Colors from the RN theme (app/theme/colors.ts). */",
    "object MMColors {",
  ];
  for (const [name, { r, g, b, a }] of Object.entries(design.colors).sort()) {
    lines.push(`    val ${kotlinName(camel(name))} = Color(0x${hex(Math.round(a * 255))}${hex(r)}${hex(g)}${hex(b)})`);
  }
  lines.push("}", "", "/** The RN font roles (app/theme/fonts.ts). */", "object MMFonts {");
  for (const [role, name] of Object.entries(design.fonts).sort()) {
    const resource = name.toLowerCase().replace(/-/g, "_");
    if (!fonts.has(resource)) throw new Error(`tokens: font ${name} has no asset ${resource}`);
    lines.push(`    val ${kotlinName(camel(role))} = FontFamily(Font(R.font.${resource}))`);
  }
  lines.push("}", "", "object MMSizing {");
  for (const [name, value] of Object.entries(design.sizing).sort()) {
    lines.push(`    const val ${kotlinName(camel(name))} = ${value}`);
  }
  lines.push("}");
  return file(designPkg(), lines);
};

/**
 * RN's `manualDayInstructions` (app/constants/manual-day-instructions.ts), the workout points per
 * manual day, from `shared/strings/manual-day-instructions.json` with the owner's corrections (#296).
 */
const manualDayInstructions = (): Buffer => {
  const { days } = readShared<{ days: Record<string, string[]> }>("strings/manual-day-instructions.json");
  const lines = [
    "/** The workout points per manual day id, in RN's order (`shared/strings/manual-day-instructions.json`). */",
    "object ManualDayInstructions {",
    "    val byDay: Map<Int, List<String>> by lazy {",
    "        mapOf(",
  ];
  for (const [day, points] of Object.entries(days).sort(([a], [b]) => Number(a) - Number(b))) {
    lines.push(`            ${day} to`, "                listOf(", ...points.map((point) => `                    ${kotlinString(point)},`), "                ),");
  }
  lines.push("        )", "    }", "}");
  return file(corePkg(), lines);
};

const kotlinDir = (main: string, pkg: string) => `${main}/kotlin/${pkg.replace(/\./g, "/")}`;

export const kotlin = {
  // A getter: the packages come from the project's config, read when the generator runs.
  get owns() {
    return [kotlinDir(CORE, corePkg()), `${CORE}/res/values/mm_strings.xml`, kotlinDir(DESIGN, designPkg())];
  },
  generate: (): Map<string, Buffer> =>
    new Map([
      [`${kotlinDir(CORE, corePkg())}/TestTags.kt`, testTags()],
      [`${kotlinDir(CORE, corePkg())}/AppConfig.kt`, appConfig()],
      [`${kotlinDir(CORE, corePkg())}/EnglishCopy.kt`, englishStrings()],
      [`${kotlinDir(CORE, corePkg())}/ManualDayInstructions.kt`, manualDayInstructions()],
      [`${CORE}/res/values/mm_strings.xml`, strings()],
      [`${kotlinDir(DESIGN, designPkg())}/Tokens.kt`, tokens()],
    ]),
};
