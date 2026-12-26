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

test("i18n placeholders become the positional ones the native generators take", async () => {
  const { positional } = await import("./strings.ts");
  assert.deepEqual(positional("Hi {{name}}, {{ count }} new for {{name}}"), { value: "Hi {0}, {1} new for {0}", args: ["name", "count"] });
  assert.deepEqual(positional("No placeholders"), { value: "No placeholders", args: [] });
});

test("a base locale's copy, from a module with spread-in parts or from JSON, keyed by its path", async () => {
  const { localeStrings } = await import("./strings.ts");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const rn = mkdtempSync(join(tmpdir(), "rn2native-locale-"));
  mkdirSync(join(rn, "src/i18n"), { recursive: true });
  writeFileSync(join(rn, "src/i18n/extra-en.ts"), `const extraEn = { cart: { total: "Total: {{amount}}" } }\nexport default extraEn\n`);
  writeFileSync(join(rn, "src/i18n/en.ts"), `import extraEn from "./extra-en"\nconst en = { common: { ok: "OK" }, login: { title: "Log In" }, ...extraEn }\nexport default en\nexport type Translations = typeof en\n`);
  writeFileSync(join(rn, "src/i18n/en.json"), JSON.stringify({ home: { greeting: "Hello {{name}}" } }));
  assert.deepEqual(localeStrings(rn, "src/i18n/en.ts"), {
    "common.ok": { kind: "i18n", sources: ["src/i18n/en.ts"], value: "OK" },
    "login.title": { kind: "i18n", sources: ["src/i18n/en.ts"], value: "Log In" },
    "cart.total": { kind: "i18n", sources: ["src/i18n/en.ts"], value: "Total: {0}", args: ["amount"] },
  });
  assert.deepEqual(localeStrings(rn, "src/i18n/en.json"), { "home.greeting": { kind: "i18n", sources: ["src/i18n/en.json"], value: "Hello {0}", args: ["name"] } });
});

test("a locale folder is left out of literal extraction; one at the top level excludes nothing else", async () => {
  const { excludedFromStrings } = await import("./sources.ts");
  const sources = (locale?: string) => ({ strings: { exclude: [], ...(locale ? { locale } : {}) } }) as never;
  assert.equal(excludedFromStrings("app/i18n/fr.ts", sources("app/i18n/en.ts")), true);
  assert.equal(excludedFromStrings("app/screens/Login.tsx", sources("app/i18n/en.ts")), false);
  assert.equal(excludedFromStrings("app/screens/Login.tsx", sources("en.json")), false);
});
