import { camel, HEADER, pascal, placeholders, readShared, swiftName, swiftString, unique } from "./names.ts";
import {
  type Config,
  INJECTED_ENV,
  listItemsByGroup,
  stringGroups,
  type Strings,
  type NativeTestIds,
  type TestIds,
  type Tokens,
  withNativeIds,
} from "./shared-types.ts";

const CORE = "ios/Modules/Sources/Core";
const DESIGN = "ios/Modules/Sources/DesignSystem";

const file = (lines: string[]): Buffer => Buffer.from(`// ${HEADER}\n${lines.join("\n")}\n`);

const testIds = (): Buffer => {
  const ids = withNativeIds(readShared<TestIds>("test-ids/test-ids.json"), readShared<NativeTestIds>("test-ids/native-test-ids.json"));
  const items = listItemsByGroup(ids);
  const groups = [...new Set([...Object.keys(ids.ids), ...items.keys()])].sort();
  const lines = ["", "/// Accessibility identifiers shared with the RN reference and the Maestro flows.", "public enum TestID {"];
  for (const group of groups) {
    lines.push(`    public enum ${pascal(group)} {`);
    const members: [string, string][] = [
      ...Object.entries(ids.ids[group] ?? {}).map(([key, id]): [string, string] => [
        camel(key),
        `        public static let ${swiftName(camel(key))} = ${swiftString(id)}`,
      ]),
      ...(items.get(group) ?? []).map(([base, prefix]): [string, string] => [
        `${camel(base)}Item`,
        `        public static func ${camel(base)}Item(_ contentId: String) -> String { ${swiftString(prefix)} + contentId }`,
      ]),
    ];
    lines.push(...unique(members, `TestID.${group}`).map(([, line]) => line).sort());
    lines.push("    }");
  }
  lines.push("}");
  return file(lines);
};

const appConfig = (): Buffer => {
  const config = readShared<Config>("config/production.json");
  const lines = [
    "import Foundation",
    "",
    "/// Production configuration. Injected values come from Info.plist, set by `ios/Config/Secrets.xcconfig`.",
    "public enum AppConfig {",
  ];
  for (const [key, value] of Object.entries(config.values).sort()) {
    const literal = typeof value === "number" ? String(value) : swiftString(value);
    lines.push(`    public static let ${swiftName(camel(key))} = ${literal}`);
  }
  for (const key of [...config.injected].sort()) {
    lines.push(
      `    public static var ${camel(key)}: String { Bundle.main.object(forInfoDictionaryKey: ${swiftString(INJECTED_ENV(key))}) as? String ?? "" }`,
    );
  }
  lines.push("}");
  return file(lines);
};

/** RN `{0}` → `%1$@`. A literal `%` is escaped only in strings that take arguments. */
const formatValue = (value: string): string =>
  placeholders(value).length
    ? value.replace(/%/g, "%%").replace(/\{(\d+)\}/g, (_, n) => `%${Number(n) + 1}$@`)
    : value;

/** Classic `.strings`: SwiftPM compiles it on every toolchain, unlike `.xcstrings`. */
const stringTable = (): Buffer => {
  const { strings } = readShared<Strings>("strings/en.json");
  const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  const lines = Object.entries(strings)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, { value }]) => `"${escape(key)}" = "${escape(formatValue(value))}";`);
  return Buffer.from(`/* ${HEADER} */\n${lines.join("\n")}\n`);
};

const stringAccessors = (): Buffer => {
  const groups = stringGroups(readShared<Strings>("strings/en.json"));
  const lines = ["import Foundation", "", "/// User-facing copy from the RN reference (`shared/strings/en.json`).", "public enum MMStrings {"];
  for (const [group, entries] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`    public enum ${pascal(group)} {`);
    const members = entries.map(([key, value]): [string, string] => {
      const name = swiftName(camel(key.slice(group.length + 1)));
      const args = placeholders(value);
      const localized = `String(localized: ${swiftString(key)}, bundle: .module)`;
      if (!args.length) return [name, `        public static var ${name}: String { ${localized} }`];
      const params = args.map((n) => `_ arg${n}: String`).join(", ");
      const values = args.map((n) => `arg${n}`).join(", ");
      return [name, `        public static func ${name}(${params}) -> String { String(format: ${localized}, ${values}) }`];
    });
    lines.push(...unique(members, `MMStrings.${group}`).map(([, line]) => line).sort());
    lines.push("    }");
  }
  lines.push("}");
  return file(lines);
};

const tokens = (): Buffer => {
  const design = readShared<Tokens>("design/tokens.json");
  const round = (n: number) => Number(n.toFixed(4));
  const lines = ["import SwiftUI", "", "/// Colors from the RN theme (`app/theme/colors.ts`).", "public enum MMColor {"];
  for (const [name, { r, g, b, a }] of Object.entries(design.colors).sort()) {
    lines.push(
      `    public static let ${swiftName(camel(name))} = Color(.sRGB, red: ${round(r / 255)}, green: ${round(g / 255)}, blue: ${round(b / 255)}, opacity: ${round(a)})`,
    );
  }
  lines.push("}", "", "/// PostScript names of the RN font roles (`app/theme/fonts.ts`).", "public enum MMFontName {");
  for (const [role, name] of Object.entries(design.fonts).sort()) {
    lines.push(`    public static let ${swiftName(camel(role))} = ${swiftString(name)}`);
  }
  lines.push("}", "", "public enum MMSizing {");
  for (const [name, value] of Object.entries(design.sizing).sort()) {
    lines.push(`    public static let ${swiftName(camel(name))}: CGFloat = ${value}`);
  }
  lines.push("}");
  return file(lines);
};

/**
 * RN's `manualDayInstructions` (app/constants/manual-day-instructions.ts), the workout points per
 * manual day, from `shared/strings/manual-day-instructions.json` with the owner's corrections (#296).
 */
const manualDayInstructions = (): Buffer => {
  const { days } = readShared<{ days: Record<string, string[]> }>("strings/manual-day-instructions.json");
  const lines = [
    "/// The workout points per manual day id, in RN's order (`shared/strings/manual-day-instructions.json`).",
    "public enum ManualDayInstructions {",
    "    public static let byDay: [Int: [String]] = [",
  ];
  for (const [day, points] of Object.entries(days).sort(([a], [b]) => Number(a) - Number(b))) {
    lines.push(`        ${day}: [`, ...points.map((point) => `            ${swiftString(point)},`), "        ],");
  }
  lines.push("    ]", "}");
  return file(lines);
};

export const swift = {
  owns: [`${CORE}/Generated`, `${CORE}/Resources`, `${DESIGN}/Generated`],
  generate: (): Map<string, Buffer> =>
    new Map([
      [`${CORE}/Generated/TestID.swift`, testIds()],
      [`${CORE}/Generated/AppConfig.swift`, appConfig()],
      [`${CORE}/Generated/MMStrings.swift`, stringAccessors()],
      [`${CORE}/Generated/ManualDayInstructions.swift`, manualDayInstructions()],
      [`${CORE}/Resources/en.lproj/Localizable.strings`, stringTable()],
      [`${DESIGN}/Generated/Tokens.swift`, tokens()],
    ]),
};
