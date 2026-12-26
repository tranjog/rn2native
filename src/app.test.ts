import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AppUnset, androidAppPackage, androidPackage, appIdentity, appIds, codePrefix, dataSettings, generatedDataPaths, iosProduct, packagePath, resourcePrefix, usesGraphql } from "./app.ts";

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
  assert.equal(androidPackage("feature.timelineindex", app), "com.example.feature.timelineindex");
  assert.equal(androidAppPackage(app), "com.example.app");
  assert.equal(packagePath("com.example.core"), "com/example/core");
});

test("a missing or malformed app block says what to set", () => {
  assert.throws(() => appIdentity(configWith(undefined)), AppUnset);
  assert.throws(() => appIdentity(configWith({ ios: { bundle_id: "a.b" }, android: {} })), /app\.name, app\.ios\.project, app\.ios\.scheme, app\.android\.application_id, app\.android\.namespace/);
  assert.throws(() => appIdentity(configWith({ name: "A", ios: { bundle_id: "a.b", project: "p", scheme: "s" }, android: { application_id: "a.b", namespace: "Com.Example" } })), /isn't a package name/);
});

test("the data layer is REST by default; GraphQL names its codegen paths, which are then generated code", () => {
  const rest = dataSettings(configWith(undefined));
  assert.deepEqual(rest, { api: "rest", android_module: ":data", graphql: undefined });
  assert.equal(usesGraphql(rest), false);
  assert.deepEqual(generatedDataPaths(rest), []);
  const path = join(mkdtempSync(join(tmpdir(), "config-")), "config.json");
  writeFileSync(path, JSON.stringify({ data: { api: "graphql", android_module: ":graphql", graphql: { ios_codegen_config: "ios/apollo.json", ios_output: "ios/Modules/Sources/API/" } } }));
  const graphql = dataSettings(path);
  assert.ok(usesGraphql(graphql));
  assert.ok(generatedDataPaths(graphql)[0].test("ios/Modules/Sources/API/Schema.swift"));
  assert.ok(!generatedDataPaths(graphql)[0].test("ios/Modules/Sources/APIClient/Client.swift"));
  writeFileSync(path, JSON.stringify({ data: { api: "both" } }));
  assert.throws(() => dataSettings(path), /data\.graphql\.ios_codegen_config/);
  writeFileSync(path, JSON.stringify({ data: { api: "soap" } }));
  assert.throws(() => dataSettings(path), /rest, graphql or both/);
});

test("the code prefix is app.code_prefix, else the app's name in PascalCase", () => {
  const app = { name: "my shop-app 2", ios: { bundle_id: "a.b", project: "x", scheme: "x" }, android: { application_id: "a.b", namespace: "a.b" } };
  assert.equal(codePrefix(app), "MyShopApp2");
  assert.equal(codePrefix({ ...app, code_prefix: "MS" }), "MS");
  assert.throws(() => codePrefix({ ...app, code_prefix: "ms" }), /must start with an upper-case letter/);
  assert.equal(resourcePrefix("MyShopApp2"), "my_shop_app2");
  assert.equal(resourcePrefix("MS"), "ms");
  assert.equal(resourcePrefix("HTTPClient"), "http_client");
});

test("rn_app_dir: the app's folder under reference/rn, never outside the RN repository", async () => {
  const { rnAppDir, rnAppPath } = await import("./app.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const config = (value?: string) => {
    const path = join(mkdtempSync(join(tmpdir(), "rn2native-appdir-")), "config.json");
    writeFileSync(path, JSON.stringify(value === undefined ? {} : { rn_app_dir: value }));
    return path;
  };
  assert.equal(rnAppPath(rnAppDir(config())), "reference/rn");
  assert.equal(rnAppPath(rnAppDir(config("."))), "reference/rn");
  assert.equal(rnAppPath(rnAppDir(config("./apps/mobile/"))), "reference/rn/apps/mobile");
  assert.throws(() => rnAppDir(config("../elsewhere")), /inside the RN repository/);
});
