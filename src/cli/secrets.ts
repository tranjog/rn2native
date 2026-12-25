// Injected build config (#40): the values shared/config/production.json lists under "injected",
// which never live in the repository. iOS reads them from ios/Config/Secrets.xcconfig (git-ignored),
// Android from the Gradle property mm.<key> or the environment variable MM_<KEY>.
//
// Nothing here prints or returns a value: only whether each key is set.
//
// rn2native config secrets (owner-run) copies the public values RN ships with from
// reference/rn/app/config/config.json into both places. The RN app commits them in that file, and
// they're in every app build, so they're the same values native must use.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT } from "./util.ts";

const XCCONFIG = "ios/Config/Secrets.xcconfig";

export const injectedKeys = (root = ROOT): string[] => JSON.parse(readFileSync(join(root, "shared/config/production.json"), "utf8")).injected ?? [];

export const envName = (key: string) => `MM_${key.toUpperCase()}`;
export const gradleName = (key: string) => `mm.${key}`;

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
    return Object.fromEntries(keys.map((key) => [key, !!settings.get(envName(key))]));
  }
  const project = parseSettings(read(join(root, "android/gradle.properties")));
  const user = parseSettings(read(join(gradleHome(env), "gradle.properties")));
  return Object.fromEntries(keys.map((key) => [key, !!(user.get(gradleName(key)) || project.get(gradleName(key)) || env[envName(key)])]));
};

/** BLOCKED `config-missing` when a build would lack an injected value (`rn2native app build`). */
export const requireInjected = (platform: "ios" | "android", options: { root?: string; env?: NodeJS.ProcessEnv } = {}) => {
  const missing = Object.entries(injectedStatus(platform, options))
    .filter(([, set]) => !set)
    .map(([key]) => key);
  if (missing.length)
    throw new Stop("BLOCKED", {
      id: "config-missing",
      message: `${platform} would build without ${missing.join(", ")} (${platform === "ios" ? XCCONFIG : `${gradleName("<key>")} in ${join("~/.gradle", "gradle.properties")} or ${envName("<key>")}`}): rn2native config secrets`,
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
  const source = join(root, "reference/rn/app/config/config.json");
  if (!existsSync(source)) throw new Stop("BLOCKED", { id: "reference-missing", message: "reference/rn isn't checked out: git submodule update --init reference/rn" });
  const rn: Record<string, unknown> = JSON.parse(readFileSync(source, "utf8"));
  const keys = injectedKeys(root);
  const absent = keys.filter((key) => typeof rn[key] !== "string" || !(rn[key] as string).trim());
  if (absent.length) throw new Stop("BLOCKED", { id: "value-missing", message: `reference/rn/app/config/config.json has no ${absent.join(", ")}` });

  const xcconfig = join(root, XCCONFIG);
  let ios = read(xcconfig);
  const properties = join(gradleHome(env), "gradle.properties");
  let android = read(properties);
  for (const key of keys) {
    const value = (rn[key] as string).trim();
    ios = setSetting(ios, envName(key), `${envName(key)} = ${xcconfigValue(value)}`);
    android = setSetting(android, gradleName(key), `${gradleName(key)}=${value}`);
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
