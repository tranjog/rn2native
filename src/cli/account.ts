// The Maestro test account and secret handling (tooling-contract.md §7). The account's values go to
// Maestro and nowhere else: prompts holding them are refused, and saved logs are redacted.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { mainRoot } from "./worktree.ts";

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["jwt", /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/],
  ["bearer-token", /\bBearer\s+[\w.~+/-]{20,}/i],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // `password=x`, `password: x`, and Gradle's Groovy `storePassword "x"`.
  // A quoted literal (`password: "…"`, `storePassword "…"`), or a properties-file `key=value`; not
  // code that assigns or declares a variable (`let password = String(…)`, `password: String`).
  ["password-assignment", /\b(password|passwd|storePassword|keyPassword)(?:\s*[:=]\s*["']|\s+["']|=(?=[^\s"'<>]))[^\s"'<>]{4,}/i],
  ["api-key", /\b(sk|pk|rk)-[A-Za-z0-9_-]{20,}/],
];

/** Names of the secret kinds found in `text`; the values in `secrets` (e.g. the test account's) count too. */
export const findSecrets = (text: string, secrets: string[] = [], allowed: string[] = publicValues()): string[] => [
  ...SECRET_PATTERNS.filter(([, pattern]) => matches(text, pattern).some((match) => !isPublic(match, allowed))).map(([name]) => name),
  ...secrets.filter((value) => value.length >= 4 && text.includes(value)).map(() => "test-account"),
];

/**
 * Values that look like secrets but are public, which the owner listed in `.rn2native/config.json`
 * (`redaction.public_values`): a demo login the RN app ships in its open source, say. A match that
 * holds one isn't a secret. The test account's values are never public.
 */
export const publicValues = (path = join(mainRoot(), ".rn2native/config.json")): string[] => {
  if (!existsSync(path)) return [];
  const values = (JSON.parse(readFileSync(path, "utf8")) as { redaction?: { public_values?: unknown } }).redaction?.public_values;
  return Array.isArray(values) ? values.filter((v): v is string => typeof v === "string" && v.length >= 4) : [];
};

const matches = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].map(([match]) => match);
const isPublic = (match: string, allowed: string[]) => allowed.some((value) => match.includes(value));

/** `text` with every secret pattern and each of `secrets` replaced by [redacted:<kind>]. */
export const redact = (text: string, secrets: string[] = [], allowed: string[] = publicValues()): string => {
  let clean = text;
  for (const value of [...secrets].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) clean = clean.split(value).join("[redacted:test-account]");
  for (const [name, pattern] of SECRET_PATTERNS)
    clean = clean.replace(new RegExp(pattern.source, `${pattern.flags}g`), (match) => (isPublic(match, allowed) ? match : `[redacted:${name}]`));
  return clean;
};

/** MAESTRO_* from the main checkout's .env, then the environment (which wins). Only MAESTRO_* lines are taken. */
export const accountEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  const file = join(mainRoot(), ".env");
  if (existsSync(file))
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?(MAESTRO_[A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    }
  for (const [key, value] of Object.entries(process.env)) if (key.startsWith("MAESTRO_") && value) env[key] = value;
  return env;
};

export const accountSecrets = () => Object.values(accountEnv()).filter((v) => v.length >= 4);

/** Redacts every text file under `dir` in place (Maestro's debug output records typed text). */
export const scrubDir = (dir: string, secrets = accountSecrets()) => {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) scrubDir(path, secrets);
    else if (/\.(json|log|txt|xml|yaml|html|jsonl|csv)$/.test(name)) {
      const text = readFileSync(path, "utf8");
      const clean = redact(text, secrets);
      if (clean !== text) writeFileSync(path, clean);
    }
  }
};
