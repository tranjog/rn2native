// What the RN app's content generators read (src/generators/sources.ts, rn_sources): where its
// theme's colors, fonts and sizing are, which folders hold its images, fonts and sounds, which
// files hold no copy, and the JSON config it ships. Found by reading the code, not by its names.

import { dirname } from "node:path";

import { type Node, type SourceFile, walk } from "./ast.ts";
import type { Fact, RnTree } from "./tree.ts";
import { COLOR, type Value, evaluator, exportsOf, flatten } from "./values.ts";

export type ThemeSettings = { dir: string; colors: string | null; fonts: string | null; sizing: string | null };
export type ContentFacts = {
  theme: Fact<ThemeSettings> | null;
  assets: Fact<{ dirs: string[]; strip_prefixes: string[] }> | null;
  strings_exclude: Fact<string[]> | null;
  config: Fact<{ file: string; public: string[]; injected: string[] }> | null;
  /** The i18n library and its locale files, when the app's copy isn't in its code. */
  i18n: Fact<{ library: string; files: string[] }> | null;
};

const isObject = (value: Value | undefined): value is Record<string, Value> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

type Candidate = { name: string; file: string; value: Record<string, Value> };

/** Each exported object, and the objects in it two levels down, by the name tokens use (`theme.colors`). */
const candidates = (files: SourceFile[], ev: ReturnType<typeof evaluator>): Candidate[] => {
  const out: Candidate[] = [];
  const visit = (name: string, file: string, value: Value | undefined, depth: number) => {
    if (!isObject(value)) return;
    out.push({ name, file, value });
    if (depth < 2) for (const [key, inner] of Object.entries(value)) if (/^[A-Za-z_$][\w$]*$/.test(key)) visit(`${name}.${key}`, file, inner, depth + 1);
  };
  for (const file of files) for (const name of exportsOf(file)) if (!name.includes("#")) visit(name, file.path, ev.value(name), 0);
  return out;
};

const leaves = (value: Value) => flatten(value);
const last = (name: string) => name.split(".").pop() ?? name;

/** The best candidate by `score`, ties to the shorter name; null when none scores. */
const best = (all: Candidate[], score: (c: Candidate) => number): Candidate | null => {
  let found: Candidate | null = null;
  let top = 0;
  for (const candidate of all) {
    const value = score(candidate);
    if (value > top || (value === top && value > 0 && found && candidate.name.length < found.name.length)) {
      found = candidate;
      top = value;
    }
  }
  return found;
};

const familyOf = (value: Value): string | null =>
  typeof value === "string" ? value : isObject(value) && typeof value.fontFamily === "string" ? value.fontFamily : null;

/** The theme's colors, fonts and sizing: the objects that hold them, wherever they're defined. */
export const detectTheme = (files: SourceFile[]): Fact<ThemeSettings> | null => {
  const ev = evaluator(files);
  const all = candidates(files, ev);
  // A theme's folder (theme/, styles/, design/, tokens/) or a theme's name (colors, palette): other
  // objects of colors (a feature's card styles) aren't the app's theme.
  const themeDir = (c: Candidate) => dirname(c.file).split("/").some((part) => /^(theme|themes|styles?|design|tokens|alf|colou?rs)$/i.test(part));
  const colorName = (c: Candidate) => /^(colou?rs?|palette)$/i.test(last(c.name));
  const colors = best(all, (c) => {
    const values = leaves(c.value);
    const colored = values.filter(([, v]) => typeof v === "string" && COLOR.test(v)).length;
    // Mostly colors, a few at least.
    if (colored < 4 || colored / values.length < 0.8 || !(themeDir(c) || colorName(c))) return 0;
    return colored + (themeDir(c) ? 1000 : 0) + (colorName(c) ? 500 : 0);
  });
  if (!colors) return null;
  // The theme's parts live together: next to the colors first.
  const near = (c: Candidate) => (dirname(c.file) === dirname(colors.file) ? 1000 : themeDir(c) ? 500 : 0);
  const fonts = best(all, (c) => {
    if (!/^(fonts?|typography|text_?styles?|font_?famil(y|ies)|type_?scale)$/i.test(last(c.name))) return 0;
    const entries = Object.values(c.value);
    const families = entries.map(familyOf).filter((family) => family && !COLOR.test(family) && !/^\d/.test(family)).length;
    return families && families / entries.length >= 0.5 && near(c) ? families + near(c) : 0;
  });
  const sizing = best(all, (c) => {
    if (!/^(spacing|space|sizes?|sizing|metrics|radii|radius|radiuses|gaps?|insets?|layout)$/i.test(last(c.name))) return 0;
    const values = leaves(c.value);
    const numbers = values.filter(([, v]) => typeof v === "number").length;
    return numbers && numbers / values.length >= 0.8 && near(c) ? numbers + near(c) + (/^(sizing|sizes|spacing|metrics)$/i.test(last(c.name)) ? 0.5 : 0) : 0;
  });
  const used = [colors, fonts, sizing].filter((c): c is Candidate => c !== null);
  const dirs = [...new Set(used.map((c) => dirname(c.file)))];
  return {
    value: { dir: commonDir(dirs), colors: colors.name, fonts: fonts?.name ?? null, sizing: sizing?.name ?? null },
    from: [...new Set(used.map((c) => c.file))],
  };
};

const commonDir = (dirs: string[]): string => {
  if (!dirs.length) return "";
  const parts = dirs.map((dir) => dir.split("/"));
  const shared: string[] = [];
  for (let i = 0; i < parts[0].length && parts.every((p) => p[i] === parts[0][i]); i++) shared.push(parts[0][i]);
  return shared.join("/") || ".";
};

const ASSET = /\.(png|jpe?g|ttf|otf|mp3|mp4)$/i;
const KIND_DIR = /^(images?|img|icons?|fonts?|sounds?|audio|videos?|media|lottie|illustrations)$/i;
const SKIP_TOP = new Set(["ios", "android", "node_modules", "web", "public", "docs", "e2e", "detox", "__tests__", "fastlane", "patches", "scripts", "coverage"]);

/** A folder that is a project of its own (a web service, another package): not the app. */
export const ownProject = (tree: RnTree, dir: string) => ["package.json", "go.mod", "Cargo.toml", "pyproject.toml"].some((file) => tree.read(dir, file) !== null);

/** The folders holding the app's images, fonts and sounds, and the path parts their keys drop. */
export const detectAssets = (tree: RnTree): Fact<{ dirs: string[]; strip_prefixes: string[] }> | null => {
  const tops = tree.list().filter((name) => !name.startsWith(".") && !SKIP_TOP.has(name) && !ownProject(tree, name));
  const files = tops.flatMap((top) => tree.files(top, (path) => ASSET.test(path) && !/(^|\/)(__tests__|__mocks__|\.storybook)\//.test(path)));
  if (!files.length) return null;
  const dirs = [...new Set(files.map((file) => file.split("/")[0]))].sort();
  // Kind folders (images/, fonts/) and components/ carry no meaning in a key; the rest of the path names the asset.
  const prefixes = new Set<string>();
  for (const file of files) {
    const parts = file.split("/").slice(0, -1);
    for (let i = 1; i < parts.length; i++) if (KIND_DIR.test(parts[i])) prefixes.add(`${parts.slice(0, i + 1).join("/")}/`);
  }
  for (const top of dirs) {
    const own = files.filter((file) => file.startsWith(`${top}/`)).map((file) => dirname(file));
    if (top !== "assets") {
      const components = `${top}/components/`;
      if (own.some((dir) => `${dir}/`.startsWith(components))) prefixes.add(components);
    }
    prefixes.add(`${top}/`);
  }
  // Longest first: a key drops the most specific prefix it has.
  let strip_prefixes = [...prefixes].sort((a, b) => b.length - a.length || a.localeCompare(b));
  // Folders whose files would share keys with another's once the prefix is gone (one per brand of a
  // white-label app: assets_a/logo.png, assets_b/logo.png) keep their prefix, so every key is one file.
  const keyOf = (file: string) => {
    const prefix = strip_prefixes.find((p) => file.startsWith(p)) ?? "";
    return file.slice(prefix.length).replace(/\.[^./]+$/, "").replace(/\/assets\//g, "/").replace(/@\dx$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
  };
  const owners = new Map<string, Set<string>>();
  for (const file of files) owners.set(keyOf(file), (owners.get(keyOf(file)) ?? new Set()).add(file.split("/")[0]));
  const clashing = new Set([...owners.values()].filter((tops) => tops.size > 1).flatMap((tops) => [...tops]));
  if (clashing.size) strip_prefixes = strip_prefixes.filter((p) => !clashing.has(p.split("/")[0]));
  return { value: { dirs, strip_prefixes }, from: files.slice(0, 20) };
};

const I18N = ["i18next", "react-i18next", "react-intl", "i18n-js", "@lingui/core", "@lingui/react", "react-native-localize", "expo-localization", "typesafe-i18n", "rosetta"];

/**
 * Locale files: JSON or gettext catalogs (Lingui's messages.po) under a locales/i18n/translations
 * folder or named by a language code, and TypeScript locale modules in such a folder (i18n/en.ts).
 */
const localeFiles = (tree: RnTree, dirs: string[]): string[] =>
  dirs.flatMap((dir) =>
    tree.files(dir, (path) => {
      const inLocales = /(^|\/)(locales?|i18n|translations?|lang(uages)?|messages)\//i.test(path);
      if (/\.(test|spec)\./.test(path)) return false;
      if (/\.(json|po)$/.test(path)) return inLocales || /(^|\/)[a-z]{2}([-_][A-Z]{2})?\.(json|po)$/.test(path);
      return inLocales && /(^|\/)[a-z]{2}([-_][A-Za-z]{2,4})?\.[jt]s$/.test(path);
    }),
  );

export const detectI18n = (tree: RnTree, dirs: string[], dependencies: Record<string, string>): Fact<{ library: string; files: string[] }> | null => {
  const library = I18N.find((name) => dependencies[name] && !["react-native-localize", "expo-localization"].includes(name)) ?? null;
  if (!library) return null;
  const files = localeFiles(tree, [...new Set([...dirs, "locales", "i18n", "translations", "assets"])].filter((dir) => tree.list().includes(dir) && !ownProject(tree, dir)));
  return { value: { library, files }, from: ["package.json", ...files.slice(0, 10)] };
};

/** What isn't copy: the theme, test ID constants. */
export const detectStringsExclude = (files: SourceFile[], theme: Fact<ThemeSettings> | null, testIdValues: Set<string>): Fact<string[]> | null => {
  const exclude = new Set<string>();
  const from: string[] = [];
  if (theme) {
    // The theme's folder when it's a folder of its own, else its files.
    const dir = theme.value.dir;
    if (dir && dir !== "." && /theme|styles?|design|tokens/i.test(dir.split("/").pop() ?? "")) exclude.add(`${dir}/`);
    else for (const file of theme.from) exclude.add(file);
    from.push(...theme.from);
  }
  // A module most of whose strings are test IDs.
  for (const file of files) {
    const strings: string[] = [];
    walk(file.ast, (node: Node, ancestors: Node[]) => {
      const parent = ancestors.at(-1)?.type;
      if (node.type === "StringLiteral" && parent !== "ImportDeclaration" && parent !== "ExportNamedDeclaration" && parent !== "ExportAllDeclaration") strings.push(node.value);
    });
    const ids = strings.filter((value) => testIdValues.has(value)).length;
    if (ids >= 3 && ids / strings.length >= 0.6) {
      exclude.add(file.path);
      from.push(file.path);
    }
  }
  return exclude.size ? { value: [...exclude].sort(), from } : null;
};

const SECRET = /key|secret|token|password|passwd|dsn|private|credential|signing|salt/i;
/** File names that are tooling or data, not the app's settings. */
const NOT_CONFIG = /^(package|app|tsconfig|babel|eas|metro|jest|firebase|google-services|lottie)\b|lottie|animation|locale|i18n|translation|fixture|mock/i;

/** The JSON config the app imports: a flat object of settings, each key public or a secret the build injects. */
export const detectConfig = (tree: RnTree, files: SourceFile[]): Fact<{ file: string; public: string[]; injected: string[] }> | null => {
  const imported = new Set<string>();
  for (const file of files)
    walk(file.ast, (node: Node) => {
      const source =
        node.type === "ImportDeclaration" ? node.source?.value : node.type === "CallExpression" && node.callee?.name === "require" ? node.arguments?.[0]?.value : undefined;
      if (typeof source !== "string" || !source.endsWith(".json") || !source.startsWith(".")) return;
      imported.add(normalize(`${dirname(file.path)}/${source}`));
    });
  const found = [...imported]
    .filter((path) => !NOT_CONFIG.test(path.split("/").pop() ?? "") && /config|env|settings|constants/i.test(path))
    .map((path) => {
      try {
        const json = JSON.parse(tree.read(path) ?? "null");
        return isObject(json) ? { path, json } : null;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is { path: string; json: Record<string, Value> } => entry !== null)
    .filter(({ json }) => {
      const values = Object.values(json);
      return values.length >= 2 && values.filter((v) => v === null || typeof v !== "object").length / values.length >= 0.7;
    });
  if (found.length !== 1) return null;
  const { path, json } = found[0];
  const keys = Object.keys(json);
  return { value: { file: path, public: keys.filter((key) => !SECRET.test(key)), injected: keys.filter((key) => SECRET.test(key)) }, from: [path] };
};

const normalize = (path: string): string => {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/");
};

export const detectContent = (tree: RnTree, dirs: string[], files: SourceFile[], dependencies: Record<string, string>, testIdValues: Set<string>): ContentFacts => {
  const theme = detectTheme(files);
  return {
    theme,
    assets: detectAssets(tree),
    strings_exclude: detectStringsExclude(files, theme, testIdValues),
    config: detectConfig(tree, files),
    i18n: detectI18n(tree, dirs, dependencies),
  };
};
