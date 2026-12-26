// shared/design/tokens.json, from the RN app's theme modules (rn_sources.theme): its colors, font
// roles and sizing, each module exporting a value under its own name.
import { appSources } from "../analyze/ast.ts";
import { RnTree } from "../analyze/tree.ts";
import { COLOR, type Value, evaluator, flatten, lookup } from "../analyze/values.ts";
import { type Generator, type Output, REF, json } from "./lib.ts";
import { rnSources } from "./sources.ts";

const NAMED: Record<string, string> = { transparent: "#00000000", white: "#ffffff", black: "#000000" };

export const parseColor = (raw: string) => {
  const value = NAMED[raw.toLowerCase()] ?? raw;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/i.exec(value);
  const hex = short ? `#${short.slice(1, 4).map((c) => c + c).join("")}${short[4] ? short[4] + short[4] : ""}` : value;
  const long = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (long) {
    const channel = (start: number) => Number.parseInt(long[1].slice(start, start + 2), 16);
    const alpha = long[2] ? Number.parseInt(long[2], 16) / 255 : 1;
    return { r: channel(0), g: channel(2), b: channel(4), a: Number(alpha.toFixed(4)) };
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(value);
  if (rgba) return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: Number(rgba[4] ?? 1) };
  throw new Error(`Unsupported color: ${raw}`);
};

/** The theme's colors, font roles and sizing, read statically from the RN source (rn_sources.theme). */
export const readTheme = (rn: string, configPath?: string) => {
  const { theme, source_dirs } = configPath ? rnSources(rn, configPath) : rnSources(rn);
  const tree = new RnTree(rn);
  // The theme's folder first, then the whole app: a name the theme folder doesn't define may come from elsewhere.
  const ev = evaluator([...appSources(tree, [theme.dir]), ...appSources(tree, source_dirs)]);
  const read = (key: "colors" | "fonts" | "sizing"): Value => {
    const name = theme[key];
    if (name === null) return {};
    const value = lookup(ev, name);
    if (value === undefined || value === null || typeof value !== "object") throw new Error(`rn_sources.theme.${key}: "${theme[key]}" isn't a constant rn2native can read in ${theme.dir} (an object of literal values)`);
    return value;
  };
  const colors = Object.fromEntries(flatten(read("colors")).filter(([, value]) => typeof value === "string" && COLOR.test(value)).map(([name, value]) => [name, { source: value as string, ...parseColor(value as string) }]));
  // A font role is a family name, or a text style holding one ({ h1: { fontFamily: "Inter-Bold", fontSize: 24 } }).
  const fontsValue = read("fonts") as Record<string, Value>;
  const fonts = Object.fromEntries(
    Object.entries(fontsValue).flatMap(([role, value]) => {
      if (typeof value === "string") return [[role, value]];
      if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, Value>).fontFamily === "string") return [[role, (value as Record<string, Value>).fontFamily]];
      return flatten(value, role).filter(([, inner]) => typeof inner === "string");
    }),
  );
  const sizing = Object.fromEntries(flatten(read("sizing")).filter(([, value]) => typeof value === "number"));
  return { colors, fonts, sizing };
};

export const tokens: Generator = {
  dir: "design",
  generate: async (): Promise<Output> => {
    const { colors, fonts, sizing } = readTheme(REF);
    return new Map([["tokens.json", json({ format: "rn2native-design-tokens/1", colors, fonts, sizing })]]);
  },
};
