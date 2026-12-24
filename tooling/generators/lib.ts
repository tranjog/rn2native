import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
export const REF = join(ROOT, "reference/rn");

/** Output files, relative to the generator's directory under shared/. */
export type Output = Map<string, Buffer>;

export type Generator = {
  dir: string;
  generate: () => Output | Promise<Output>;
};

const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, sorted(object[key])]),
    );
  }
  return value;
};

export const json = (value: unknown): Buffer =>
  Buffer.from(`${JSON.stringify(sorted(value), null, 2)}\n`);

export const trackedFiles = (...paths: string[]): string[] =>
  execFileSync("git", ["-C", REF, "ls-files", "-z", "--", ...paths], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
