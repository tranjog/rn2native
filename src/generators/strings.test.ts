// node --test "src/generators/*.test.ts"
import assert from "node:assert/strict";
import { test } from "node:test";

import { addNative, correct, keepBreaks, normalize } from "./strings.ts";

test("a correction replaces the RN text it names", () => {
  const strings = { "a.typo": { value: "will stored" }, "a.fine": { value: "Fine" } };
  assert.deepEqual(correct(strings, { "a.typo": { from: "will stored", to: "will be stored" } }), {
    "a.typo": { value: "will be stored" },
    "a.fine": { value: "Fine" },
  });
});

test("a correction of a key RN doesn't have fails", () => {
  assert.throws(() => correct({}, { "a.gone": { from: "x", to: "y" } }), /doesn't have/);
});

test("a correction whose RN text changed fails rather than overwriting it", () => {
  assert.throws(() => correct({ "a.key": { value: "new RN text" } }, { "a.key": { from: "old RN text", to: "fixed" } }), /but RN has/);
});

test("native copy joins the RN copy under its own key", () => {
  const strings = { "a.rn": { kind: "prop", sources: ["app/a.tsx:1"], value: "RN" } };
  assert.deepEqual(addNative(strings, { "b.native": "Native" }), {
    "a.rn": { kind: "prop", sources: ["app/a.tsx:1"], value: "RN" },
    "b.native": { kind: "native", sources: [], value: "Native" },
  });
});

test("native copy under a key RN has fails rather than shadowing it", () => {
  const strings = { "a.rn": { kind: "prop", sources: ["app/a.tsx:1"], value: "RN" } };
  assert.throws(() => addNative(strings, { "a.rn": "Native" }), /already has/);
});

test("a string literal keeps RN's line breaks, without the spaces around them (#296)", () => {
  assert.equal(keepBreaks("Daily \nroutine \nintroduction"), "Daily\nroutine\nintroduction");
  assert.equal(keepBreaks("Ooops!\nSomething has\ngone wrong"), "Ooops!\nSomething has\ngone wrong");
  // A template literal's source line break, indented, before an escaped one: a blank line.
  assert.equal(keepBreaks("athlete.\n\t\t\t\t\t\t\nYour companion"), "athlete.\n\nYour companion");
  assert.equal(keepBreaks("  two   spaces\t"), "two spaces");
});

test("JSX text joins its lines with spaces, as RN does", () => {
  assert.equal(normalize("Week\n        one"), "Week one");
});
