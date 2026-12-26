import assert from "node:assert/strict";
import { test } from "node:test";

import "./gate.ts";
import { lintFindings, relockedFiles, relockedTests, testsRelock } from "./tests.ts";

test("relock re-hashes the locked files and names the ones that changed or are gone", () => {
  const now: Record<string, string | null> = { "a.kt": "a1", "b.kt": "b2", "c.yaml": null };
  const { files, changed } = relockedFiles({ "a.kt": "a1", "b.kt": "b1", "c.yaml": "c1" }, (f) => now[f] ?? null);
  assert.deepEqual(files, { "a.kt": "a1", "b.kt": "b2" });
  assert.deepEqual(changed, ["b.kt", "c.yaml"]);
});

test("relock follows the test names: a removed test stops being required, a new one is", () => {
  // The lock's file declared a, old and z (z locked for another checkpoint); the owner replaced old with new1 and new2.
  const r = relockedTests(["a", "old"], ["a", "old", "z"], ["a", "new1", "new2", "z"]);
  assert.deepEqual(r, { tests: ["a", "new1", "new2"], added: ["new1", "new2"], removed: ["old"] });
  // Again after the fix (the lock already holds the new names): nothing changes.
  assert.deepEqual(relockedTests(r.tests, ["a", "old", "z"], ["a", "new1", "new2", "z"]).tests, ["a", "new1", "new2"]);
  // A relock that only edits a test's body keeps the names.
  assert.deepEqual(relockedTests(["a"], ["a", "z"], ["a", "z"]), { tests: ["a"], added: [], removed: [] });
});

test("relock refuses an rn2native agent run worker", () => {
  assert.throws(
    () => testsRelock(["timeline.index", "skeleton", "android", "--reason", "r"], false),
    (e: { failure?: { id: string } }) => e.failure?.id === "worker-refused",
  );
});

test("tests check keeps only lint findings in the scope's test files", () => {
  const output = JSON.stringify({
    status: "FAIL",
    failures: [
      { id: "x", tool: "ktlint", message: "m", file: "android/feature/t/src/test/T.kt", line: 27 },
      { id: "x", tool: "ktlint", message: "m", file: "android/feature/t/src/main/V.kt", line: 3 },
    ],
  });
  const found = lintFindings(output, ["android/feature/t/src/test/T.kt"], "lint.json");
  assert.deepEqual(found.map((f) => [f.id, f.file, f.artifact]), [["lint", "android/feature/t/src/test/T.kt", "lint.json"]]);
  assert.equal(lintFindings("not json", [])[0].id, "lint-failed");
});
