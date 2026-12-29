// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { rewriteImports } from "../../scripts/compile.ts";
import { TOOL, script } from "../home.ts";

test("the npm package's compiled sources import each other as .js", () => {
  assert.equal(rewriteImports(`import { a } from "./a.ts";`), `import { a } from "./a.js";`);
  assert.equal(rewriteImports(`export { b } from '../b/c.ts';`), `export { b } from '../b/c.js';`);
  assert.equal(rewriteImports(`const m = await import("./lazy.ts");`), `const m = await import("./lazy.js");`);
  assert.equal(rewriteImports(`import { parse } from "yaml";`), `import { parse } from "yaml";`, "a package import stays");
  assert.equal(rewriteImports(`const name = "./not-an-import.ts";`), `const name = "./not-an-import.ts";`, "a string that isn't an import stays");
});

test("a script runs from its source in a checkout, and from its compiled .js in the package", () => {
  const ts = "src/cli/watchdog.ts";
  assert.ok(existsSync(join(TOOL, ts)));
  assert.equal(script(ts), existsSync(join(TOOL, "src/cli/watchdog.js")) ? join(TOOL, "src/cli/watchdog.js") : join(TOOL, ts));
});
