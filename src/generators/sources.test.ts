import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { keyFor } from "./assets.ts";
import { excludedFromStrings, rnSources } from "./sources.ts";

const project = (config?: object) => {
  const dir = mkdtempSync(join(tmpdir(), "rn-sources-"));
  const rn = join(dir, "rn");
  mkdirSync(join(rn, "src"), { recursive: true });
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ schema: "rn2native-config/1", ...(config && { rn_sources: config }) }));
  return { rn, path };
};

test("without rn_sources, the RN app's own folder is the source, its theme left out of the strings", () => {
  const { rn, path } = project();
  const sources = rnSources(rn, path);
  assert.deepEqual(sources.source_dirs, ["src"]);
  assert.deepEqual(sources.theme, { dir: "src/theme", colors: "color", fonts: "typography", sizing: "sizing" });
  assert.deepEqual(sources.assets.dirs, ["src", "assets"]);
  assert.equal(sources.config, undefined);
  assert.equal(excludedFromStrings("src/theme/color.ts", sources), true);
  assert.equal(excludedFromStrings("src/screens/Home.test.tsx", sources), true);
  assert.equal(excludedFromStrings("src/screens/Home.tsx", sources), false);
});

test("rn_sources settings replace the defaults, a theme setting only the names it gives", () => {
  const { rn, path } = project({
    source_dirs: ["app"],
    strings: { exclude: ["app/constants/testIds"] },
    theme: { dir: "app/styles", colors: "palette" },
    constants: [{ module: "app/constants/tips.ts", export: "tips", out: "tips.json" }],
  });
  const sources = rnSources(rn, path);
  assert.deepEqual(sources.source_dirs, ["app"]);
  assert.deepEqual(sources.theme, { dir: "app/styles", colors: "palette", fonts: "typography", sizing: "sizing" });
  assert.equal(excludedFromStrings("app/constants/testIds.ts", sources), true);
  assert.equal(excludedFromStrings("app/theme/color.ts", sources), false);
  assert.equal(sources.constants[0].out, "tips.json");
});

test("an asset's key drops the first matching prefix and any assets/ folder", () => {
  const strip = ["src/components/", "assets/images/", "assets/"];
  assert.equal(keyFor("src/components/card/assets/bg.png", strip), "card_bg");
  assert.equal(keyFor("assets/images/Logo-Dark.png", strip), "logo_dark");
  assert.equal(keyFor("ios/MyApp/tap.mp3", strip), "ios_myapp_tap");
  assert.throws(() => keyFor("assets/images/class.png", strip), /Invalid asset key: class/);
});
