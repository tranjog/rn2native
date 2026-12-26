// Where the RN app keeps what rn2native generates shared/ from: .rn2native/config.json
// "rn_sources" (docs/configuration.md), with defaults for a common layout. Paths are relative to
// the RN checkout (reference/rn).
//
//   "rn_sources": {
//     "source_dirs": ["src"],
//     "strings": { "exclude": ["src/theme/", "src/constants/testIds"] },
//     "assets": { "dirs": ["src", "assets"], "strip_prefixes": ["src/components/", "assets/images/"],
//                 "native": [{ "source": "ios/MyApp/tap.mp3", "same_as": "android/app/src/main/res/raw/tap.mp3" }] },
//     "theme": { "dir": "src/theme", "colors": "color", "fonts": "typography", "sizing": "sizing" },
//     "constants": [{ "module": "src/constants/tips.ts", "export": "tips", "out": "tips.json" }],
//     "config": { "file": "src/config/config.json", "public": ["api_url"], "injected": ["api_key"] }
//   }

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { configFile } from "../home.ts";

export type RnSources = {
  /** The app's own code: strings are extracted from it, assets found in it. */
  source_dirs: string[];
  /**
   * `exclude`: path prefixes left out of extraction. `locale`: an i18n library's base locale module
   * (i18next, LinguiJS…: `export default { loginScreen: { logIn: "Log In" } }`): its entries are the
   * copy, keyed by their path (loginScreen.logIn), and its folder is left out of extraction.
   */
  strings: { exclude: string[]; locale?: string };
  assets: {
    dirs: string[];
    /** Leading path parts dropped from an asset's key: `src/components/` makes `src/components/card/bg.png` `card_bg`. */
    strip_prefixes: string[];
    /** Files the native projects ship that RN keeps outside its JS (a sound in the iOS project), and the copy each must equal. */
    native: Array<{ source: string; same_as?: string }>;
  };
  /** Modules in `dir` exporting, under their own name, the colors (name → color), font roles and sizing. */
  /** Each a constant's name (`colors`) or a path into one (`theme.colors`); null: the app has none. */
  theme: { dir: string; colors: string | null; fonts: string | null; sizing: string | null };
  /** RN constants the native apps need as data: `module`'s export `export`, written to shared/content/<out>. */
  constants: Array<{ module: string; export: string; out: string }>;
  /**
   * The RN app's JSON config: every key is `public` (copied into shared/config) or `injected` (a
   * secret the build injects; only its name is kept). An unclassified key fails `gen`, so a new RN
   * key can't reach the repo without a decision. Left out: the app has no config to carry over.
   */
  config?: { file: string; public: string[]; injected: string[] };
};

/** Always left out of string extraction: tests, type declarations, generated code. */
export const STRINGS_ALWAYS_EXCLUDED = [/\.test\.[jt]sx?$/, /\.d\.ts$/, /(^|\/)__generated__\//, /(^|\/)__tests__\//];

export const rnSources = (rn: string, path = configFile("config.json")): RnSources => {
  const raw = (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { rn_sources?: Partial<RnSources> }).rn_sources : undefined) ?? {};
  const source_dirs = raw.source_dirs ?? ["src", "app"].filter((dir) => existsSync(join(rn, dir)));
  const main = source_dirs[0] ?? "src";
  return {
    source_dirs,
    strings: { exclude: raw.strings?.exclude ?? [`${main}/theme/`], ...(raw.strings?.locale ? { locale: raw.strings.locale } : {}) },
    assets: {
      dirs: raw.assets?.dirs ?? [...source_dirs, "assets"],
      strip_prefixes: raw.assets?.strip_prefixes ?? [...source_dirs.map((dir) => `${dir}/components/`), "assets/fonts/", "assets/images/", "assets/"],
      native: raw.assets?.native ?? [],
    },
    theme: { dir: `${main}/theme`, colors: "color", fonts: "typography", sizing: "sizing", ...raw.theme },
    constants: raw.constants ?? [],
    config: raw.config,
  };
};

/** Whether `path` is left out of string extraction: an `exclude` entry is a path prefix. */
export const excludedFromStrings = (path: string, sources: RnSources) =>
  STRINGS_ALWAYS_EXCLUDED.some((pattern) => pattern.test(path)) ||
  sources.strings.exclude.some((prefix) => path.startsWith(prefix)) ||
  (sources.strings.locale?.includes("/") === true && path.startsWith(sources.strings.locale.replace(/[^/]*$/, "")));
