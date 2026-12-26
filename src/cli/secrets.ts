// Injected build config (#40): the values shared/config/production.json lists under "injected",
// which never live in the repository. iOS reads them from ios/Config/Secrets.xcconfig (git-ignored),
// Android from the Gradle property <prefix>.<key> or the environment variable <PREFIX>_<KEY>
// (.rn2native/config.json "secrets.prefix", default APP).
//
// Nothing here prints or returns a value: only whether each key is set.
//
// rn2native config secrets (owner-run) copies the public values the RN app ships with, from the JSON
// file "secrets.rn_values" names in the RN reference (reference/rn), into both places. An RN app
// commits such values (public SDK keys, endpoints) and every build carries them, so they're the
// same values native must use. Real secrets aren't in the RN repository: set them yourself.

import { injectedEnvName, injectedGradleName, rnAppDir, rnAppPath, secretsSettings } from "../app.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { rnSources } from "../generators/sources.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT } from "./util.ts";

const XCCONFIG = "ios/Config/Secrets.xcconfig";

export const injectedKeys = (root = ROOT): string[] => JSON.parse(readFileSync(join(root, "shared/config/production.json"), "utf8")).injected ?? [];

// The names come from .rn2native/config.json "secrets.prefix" (default APP).
const prefixOf = (root: string) => secretsSettings(join(root, ".rn2native/config.json")).prefix;
export const envName = (key: string, root = ROOT) => injectedEnvName(key, prefixOf(root));
export const gradleName = (key: string, root = ROOT) => injectedGradleName(key, prefixOf(root));

/** Gradle's user home, where `gradle.properties` holds machine-wide properties. */
export const gradleHome = (env = process.env) => env.GRADLE_USER_HOME ?? join(homedir(), ".gradle");

/** `name = value` (xcconfig) or `name=value` (properties) lines, as a map; comments skipped. */
export const parseSettings = (text: string): Map<string, string> =>
  new Map(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("//") && !line.startsWith("#"))
      .flatMap((line) => {
        const at = line.indexOf("=");
        return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()] as [string, string]] : [];
      }),
  );

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** Which injected keys a platform's build will get (true) or build without (false). */
export const injectedStatus = (platform: "ios" | "android", options: { root?: string; env?: NodeJS.ProcessEnv } = {}): Record<string, boolean> => {
  const root = options.root ?? ROOT;
  const env = options.env ?? process.env;
  const keys = injectedKeys(root);
  if (platform === "ios") {
    const settings = parseSettings(read(join(root, XCCONFIG)));
    return Object.fromEntries(keys.map((key) => [key, !!settings.get(envName(key, root))]));
  }
  const project = parseSettings(read(join(root, "android/gradle.properties")));
  const user = parseSettings(read(join(gradleHome(env), "gradle.properties")));
  return Object.fromEntries(keys.map((key) => [key, !!(user.get(gradleName(key, root)) || project.get(gradleName(key, root)) || env[envName(key, root)])]));
};

/** BLOCKED `config-missing` when a build would lack an injected value (`rn2native app build`). */
export const requireInjected = (platform: "ios" | "android", options: { root?: string; env?: NodeJS.ProcessEnv } = {}) => {
  const root = options.root ?? ROOT;
  const missing = Object.entries(injectedStatus(platform, options))
    .filter(([, set]) => !set)
    .map(([key]) => key);
  if (missing.length)
    throw new Stop("BLOCKED", {
      id: "config-missing",
      message: `${platform} would build without ${missing.join(", ")} (${platform === "ios" ? XCCONFIG : `${gradleName("<key>", root)} in ${join("~/.gradle", "gradle.properties")} or ${envName("<KEY>", root)}`}): rn2native config secrets`,
    });
};

/** Sets `name` to `value` in a settings file's text: replaces an existing line, else appends one. */
export const setSetting = (text: string, name: string, line: string): string => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => {
    const t = l.trim();
    return !t.startsWith("//") && !t.startsWith("#") && t.slice(0, Math.max(t.indexOf("="), 0)).trim() === name;
  });
  if (at >= 0) {
    lines[at] = line;
    return lines.join("\n");
  }
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
};

/** In xcconfig `//` starts a comment, so a `/` in a value is written `$()/`. */
export const xcconfigValue = (value: string) => value.replaceAll("/", "$()/");

/** rn2native config secrets: the RN reference's public values into Secrets.xcconfig and gradle.properties. */
export const configSecrets = (env = process.env, root = ROOT): Result => {
  const config = join(root, ".rn2native/config.json");
  // The RN app's config file, unless "secrets.rn_values" names another.
  const file = secretsSettings(config).rn_values ?? rnSources(join(root, rnAppPath(rnAppDir(config))), config).config?.file;
  if (!file)
    throw new Stop("BLOCKED", {
      id: "rn-values-unset",
      message: '.rn2native/config.json names no RN config file ("rn_sources.config.file" or "secrets.rn_values"): set one, or set each key yourself (docs/configuration.md)',
    });
  const source = join(root, rnAppPath(rnAppDir(config)), file);
  if (!existsSync(source)) throw new Stop("BLOCKED", { id: "reference-missing", message: `${rnAppPath(rnAppDir(config))}/${file} doesn't exist: git submodule update --init reference/rn, or fix "secrets.rn_values"` });
  const rn: Record<string, unknown> = JSON.parse(readFileSync(source, "utf8"));
  const keys = injectedKeys(root);
  const absent = keys.filter((key) => typeof rn[key] !== "string" || !(rn[key] as string).trim());
  if (absent.length) throw new Stop("BLOCKED", { id: "value-missing", message: `${rnAppPath(rnAppDir(config))}/${file} has no ${absent.join(", ")}` });

  const xcconfig = join(root, XCCONFIG);
  let ios = read(xcconfig);
  const properties = join(gradleHome(env), "gradle.properties");
  let android = read(properties);
  for (const key of keys) {
    const value = (rn[key] as string).trim();
    ios = setSetting(ios, envName(key, root), `${envName(key, root)} = ${xcconfigValue(value)}`);
    android = setSetting(android, gradleName(key, root), `${gradleName(key, root)}=${value}`);
  }
  mkdirSync(dirname(xcconfig), { recursive: true });
  writeFileSync(xcconfig, ios, { mode: 0o600 });
  mkdirSync(dirname(properties), { recursive: true });
  writeFileSync(properties, android);
  return result("config secrets", "PASS", [], { keys, ios: injectedStatus("ios", { root, env }), android: injectedStatus("android", { root, env }), files: [XCCONFIG, join("~/.gradle", "gradle.properties")] });
};

export const configCommand = (args: string[]): Result => {
  if (args[0] === "secrets" && args.length === 1) return configSecrets();
  throw new UsageError("rn2native config secrets");
};
