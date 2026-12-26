import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { launchRoute, skeletonPlan, skeletonValues } from "./new.ts";

const app = {
  name: 'Shop "Daily"',
  ios: { bundle_id: "com.shop.daily", project: "ios/ShopDaily.xcodeproj", scheme: "ShopDaily" },
  android: { application_id: "com.shop.daily", namespace: "com.shop" },
};

test("the skeleton's names come from the app's identity, the display name escaped for the project file", () => {
  const values = skeletonValues(app, "Shop", "Login", ":data");
  assert.equal(values.__Prefix__, "Shop");
  assert.equal(values.__Project__, "ShopDaily");
  assert.equal(values.__AppName__, 'Shop \\"Daily\\"');
  assert.equal(values.__namespace_path__, "com/shop");
  assert.equal(values.__app_package_path__, "com/shop/daily");
  assert.equal(values.__launch_route__, "Login");
  assert.equal(values.__data_module_dir__, "data");
});

test("an Xcode project outside ios/, or a product named apart from the scheme, isn't one the skeleton makes", () => {
  assert.throws(() => skeletonValues({ ...app, ios: { ...app.ios, project: "apps/ShopDaily.xcodeproj" } }, "Shop", "", ":data"), /ios\/<Name>\.xcodeproj/);
  assert.throws(() => skeletonValues({ ...app, ios: { ...app.ios, product: "Other" } }, "Shop", "", ":data"), /named after its scheme/);
});

test("every skeleton path is named for the app: no placeholder is left", () => {
  const values = skeletonValues(app, "Shop", "Login", ":data");
  const paths = skeletonPlan("ios", values).map(([, destination]) => destination);
  assert.ok(paths.includes("ios/ShopDaily.xcodeproj/project.pbxproj"));
  assert.ok(paths.includes("ios/Modules/Sources/ShopTestSupport/Render.swift"));
  assert.deepEqual(paths.filter((path) => /__\w+__/.test(path)), []);
  const android = skeletonPlan("android", values).map(([, destination]) => destination);
  assert.ok(android.includes("android/data/build.gradle.kts"));
  assert.ok(android.some((path) => /^android\/app\/src\/main\/kotlin\/.+\/shell\/FeatureRegistry\.kt$/.test(path)));
  assert.deepEqual(android.filter((path) => /__\w+__/.test(path)), []);
});

test("every placeholder in the skeleton's files has a value", () => {
  const values = skeletonValues(app, "Shop", "Login", ":data");
  const unknown = (["common", "ios", "android"] as const)
    .flatMap((platform) => skeletonPlan(platform, values))
    .flatMap(([source]) => [...readFileSync(source, "latin1").matchAll(/__[A-Za-z_]+?__/g)].map(([name]) => `${source}: ${name}`))
    .filter((entry) => !(entry.split(": ")[1] in values));
  assert.deepEqual(unknown, []);
});

test("a new install opens on the signed-out launch screen, else the signed-in one", () => {
  const config = (launch: object) => {
    const path = join(mkdtempSync(join(tmpdir(), "rn2native-new-")), "config.json");
    writeFileSync(path, JSON.stringify({ launch }));
    return path;
  };
  assert.equal(launchRoute(config({ "signed-in": { screen: "Home" }, "signed-out": { screen: "Login" } })), "Login");
  assert.equal(launchRoute(config({ "signed-in": { screen: "Home" } })), "Home");
  assert.equal(launchRoute(config({})), "");
});
