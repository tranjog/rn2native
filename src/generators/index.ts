// Generates the parts of shared/ that the RN repo doesn't export.
//
//   node src/generators/index.ts [--check] [tokens|config|constants|assets|strings|test-ids ...]
//
// --check writes nothing and exits 1 if any committed output is stale.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { assets } from "./assets.ts";
import { config } from "./config.ts";
import { constants } from "./constants.ts";
import { type Generator, ROOT } from "./lib.ts";
import { strings } from "./strings.ts";
import { testIds } from "./testIds.ts";
import { tokens } from "./tokens.ts";

const ALL: Record<string, Generator> = { assets, config, constants, strings, "test-ids": testIds, tokens };

const args = process.argv.slice(2);
const check = args.includes("--check");
const names = args.filter((arg) => arg !== "--check");
for (const name of names) {
  if (!ALL[name]) {
    console.error(`Unknown generator: ${name}`);
    process.exit(64);
  }
}

const filesIn = (dir: string): string[] => {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== ".DS_Store")
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
  } catch {
    return [];
  }
};

let stale = 0;
for (const name of names.length ? names : Object.keys(ALL)) {
  const generator = ALL[name];
  const output = await generator.generate();
  const target = join(ROOT, "shared", generator.dir);
  if (check) {
    const existing = new Set(filesIn(target));
    const problems = [...existing].filter((file) => !output.has(file));
    for (const [file, data] of output) {
      if (!existing.has(file) || !readFileSync(join(target, file)).equals(data)) problems.push(file);
    }
    stale += problems.length;
    console.log(`${name}: ${problems.length ? `${problems.length} stale (${problems.slice(0, 5).join(", ")})` : "up to date"}`);
  } else {
    rmSync(target, { recursive: true, force: true });
    for (const [file, data] of output) {
      mkdirSync(dirname(join(target, file)), { recursive: true });
      writeFileSync(join(target, file), data);
    }
    console.log(`${name}: wrote ${output.size} files`);
  }
}
if (stale) process.exit(1);
