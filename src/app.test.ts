import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AppUnset, androidAppPackage, androidPackage, appIdentity, appIds, iosProduct, packagePath } from "./app.ts";

const configWith = (app: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), "config-")), "config.json");
  writeFileSync(path, JSON.stringify({ schema: "rn2native-config/1", app }));
  return path;
};

test("the app's identity comes from config, with the product and app package defaulted", () => {
  const app = appIdentity(
    configWith({ name: "Example", ios: { bundle_id: "com.example.app", project: "ios/Example.xcodeproj", scheme: "Example" }, android: { application_id: "com.example.app", namespace: "com.example" } }),
  );
  assert.deepEqual(appIds(app), { ios: "com.example.app", android: "com.example.app" });
  assert.equal(iosProduct(app), "Example");
  assert.equal(androidPackage("feature.todayindex", app), "com.example.feature.todayindex");
  assert.equal(androidAppPackage(app), "com.example.app");
  assert.equal(packagePath("com.example.core"), "com/example/core");
});

test("a missing or malformed app block says what to set", () => {
  assert.throws(() => appIdentity(configWith(undefined)), AppUnset);
  assert.throws(() => appIdentity(configWith({ ios: { bundle_id: "a.b" }, android: {} })), /app\.name, app\.ios\.project, app\.ios\.scheme, app\.android\.application_id, app\.android\.namespace/);
  assert.throws(() => appIdentity(configWith({ name: "A", ios: { bundle_id: "a.b", project: "p", scheme: "s" }, android: { application_id: "a.b", namespace: "Com.Example" } })), /isn't a package name/);
});
