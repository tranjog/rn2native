// Compiles rn2native's TypeScript for the npm package: `node scripts/compile.ts build | clean`.
//
// rn2native runs its .ts files with Node's type stripping, which Node refuses for files under
// node_modules, where npm installs a package. So `npm pack` (prepack) writes a .js file beside each
// source, with relative imports pointing at .js, and postpack removes them. The entry points run the
// .js file when there is one (home.ts `script`, bin/rn2native, libexec/).
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");

/** Every source file to compile: TypeScript, not a test or a declaration file. */
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [path] : [];
  });

/** A relative import of a .ts file, static or dynamic, pointed at its .js. */
export const rewriteImports = (code: string): string =>
  code.replace(/((?:\bfrom|\bimport)\s*\(?\s*)(["'])(\.{1,2}\/[^"']+)\.ts\2/g, "$1$2$3.js$2");

const command = process.argv[2];
if (command === "build") {
  for (const path of sources(SRC)) {
    const code = stripTypeScriptTypes(readFileSync(path, "utf8"), { mode: "strip" });
    writeFileSync(path.replace(/\.ts$/, ".js"), rewriteImports(code));
  }
} else if (command === "clean") {
  for (const path of sources(SRC)) {
    const js = path.replace(/\.ts$/, ".js");
    if (existsSync(js)) rmSync(js);
  }
} else if (command !== undefined) {
  console.error("usage: node scripts/compile.ts build | clean");
  process.exit(64);
}
