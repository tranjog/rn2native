// Generates the committed Swift and Kotlin sources from shared/.
//
//   node src/generators/platform/index.ts [--check] [swift|kotlin|apollo-ios ...]
//
// Each generator owns its paths: files there that it no longer produces are deleted.
// --check writes nothing and exits 1 if any owned path is stale.
import { usesGraphql } from "../../app.ts";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { ROOT } from "../lib.ts";
import { apolloIos } from "./apollo-ios.ts";
import { kotlin } from "./kotlin.ts";
import { swift } from "./swift.ts";

type PlatformGenerator = { owns: string[]; generate: () => Map<string, Buffer> };
// Apollo iOS codegen only for a GraphQL data layer (.rn2native/config.json "data").
const ALL: Record<string, PlatformGenerator> = { swift, kotlin, ...(usesGraphql() ? { "apollo-ios": apolloIos } : {}) };

const args = process.argv.slice(2);
const check = args.includes("--check");
const names = args.filter((arg) => arg !== "--check");
for (const name of names) {
  if (!ALL[name]) {
    console.error(`Unknown generator: ${name}`);
    process.exit(64);
  }
}

/** Existing files under an owned path, relative to ROOT. */
const existing = (owned: string): string[] => {
  const path = join(ROOT, owned);
  try {
    if (statSync(path).isFile()) return [owned];
  } catch {
    return [];
  }
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
};

let stale = 0;
for (const name of names.length ? names : Object.keys(ALL)) {
  const generator = ALL[name];
  const output = generator.generate();
  const current = generator.owns.flatMap(existing);
  if (check) {
    const problems = current.filter((file) => !output.has(file));
    for (const [file, data] of output) {
      if (!current.includes(file) || !readFileSync(join(ROOT, file)).equals(data)) problems.push(file);
    }
    stale += problems.length;
    console.log(`${name}: ${problems.length ? `${problems.length} stale (${problems.slice(0, 5).join(", ")})` : "up to date"}`);
  } else {
    for (const file of current) if (!output.has(file)) rmSync(join(ROOT, file));
    for (const [file, data] of output) {
      mkdirSync(dirname(join(ROOT, file)), { recursive: true });
      writeFileSync(join(ROOT, file), data);
    }
    console.log(`${name}: wrote ${output.size} files`);
  }
}
if (stale) process.exit(1);
