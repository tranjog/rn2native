// rn2native is for any React Native app: no file names or mentions the app it was first built for.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { TOOL } from "./home.ts";

// Assembled here so this file doesn't match itself.
const NAMES = new RegExp(["mobility[ _-]?manual", "mm" + "native", "sonny[ _-]?" + "webster"].join("|"), "i");

test("no tracked file names or mentions the first ported app", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: TOOL, encoding: "utf8" }).split("\n").filter(Boolean);
  assert.deepEqual(files.filter((file) => NAMES.test(file)), [], "file paths");
  const hits = (() => {
    try {
      return execFileSync("git", ["grep", "-I", "-l", "-i", "-E", NAMES.source], { cwd: TOOL, encoding: "utf8" }).split("\n").filter(Boolean);
    } catch {
      return []; // git grep exits 1 when nothing matches
    }
  })();
  assert.deepEqual(hits, [], "file contents");
});
