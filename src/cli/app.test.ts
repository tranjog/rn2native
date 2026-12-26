import assert from "node:assert/strict";
import { test } from "node:test";

test("an RN build is reused only when it's newer than the checkout of the pinned commit", async () => {
  const { rnBuildCurrent } = await import("./app.ts");
  assert.equal(rnBuildCurrent(null, 100), false, "no build yet");
  assert.equal(rnBuildCurrent(99, 100), false, "built before HEAD moved: maybe from another commit");
  assert.equal(rnBuildCurrent(100, 100), false);
  assert.equal(rnBuildCurrent(101, 100), true);
});

test("the RN reference's Android build: the app's own e2e build type, else Release", async () => {
  const { rnAndroidApk, rnAndroidBuildType } = await import("./app.ts");
  assert.equal(rnAndroidBuildType('android {\n  buildTypes {\n    debug {}\n    e2e {\n      initWith release\n    }\n  }\n}'), "e2e");
  assert.equal(rnAndroidBuildType('android {\n  buildTypes {\n    create("e2e") {\n    }\n  }\n}'), "e2e");
  assert.equal(rnAndroidBuildType("android {\n  buildTypes {\n    debug {}\n    release {}\n  }\n}"), "release");
  assert.equal(rnAndroidApk("release"), "android/app/build/outputs/apk/release/app-release.apk");
});

test("the RN checkout installs with the package manager its lockfile names", async () => {
  const { rnInstallCommand } = await import("./app.ts");
  const has = (...names: string[]) => (name: string) => names.includes(name);
  assert.deepEqual(rnInstallCommand(has("yarn.lock")), ["yarn", ["install", "--frozen-lockfile"]]);
  assert.deepEqual(rnInstallCommand(has("pnpm-lock.yaml")), ["pnpm", ["install", "--frozen-lockfile"]]);
  assert.deepEqual(rnInstallCommand(has("bun.lockb")), ["bun", ["install", "--frozen-lockfile"]]);
  assert.deepEqual(rnInstallCommand(has("package-lock.json")), ["npm", ["ci", "--no-audit", "--no-fund"]]);
  assert.deepEqual(rnInstallCommand(has()), ["npm", ["install", "--no-audit", "--no-fund"]]);
});

test("a project's config needn't set the run limits: defaults fill them", async () => {
  const { CONFIG_DEFAULTS } = await import("./util.ts");
  assert.equal(CONFIG_DEFAULTS.build_timeout_minutes, 30);
  assert.equal(CONFIG_DEFAULTS.agent_timeout_minutes, 90);
});

test("iOS 27 reference builds get a scene delegate when the app declares no scene manifest", async () => {
  const { needsSceneShim, withSceneManifest, withSceneDelegate, SCENE_DELEGATE } = await import("./app.ts");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleName</key>\n\t<string>App</string>\n</dict>\n</plist>\n`;
  assert.equal(needsSceneShim(plist, "27.2"), true);
  assert.equal(needsSceneShim(plist, "26.4"), false, "older SDKs launch without scenes");
  assert.equal(needsSceneShim(plist, ""), false, "no SDK found: leave the app alone");
  const shimmed = withSceneManifest(plist);
  assert.equal(needsSceneShim(shimmed, "27.2"), false, "the app's own manifest wins");
  assert.match(shimmed, new RegExp(`<string>${SCENE_DELEGATE}</string>\\n[\\s\\S]*</dict>\\n</dict>\\n</plist>\\n$`), "inside the top-level dict");
  const swift = withSceneDelegate("import React\nclass AppDelegate {}\n", "ios/App/AppDelegate.swift");
  assert.match(swift, /^import UIKit\nimport React\n/);
  assert.match(swift, new RegExp(`@objc\\(${SCENE_DELEGATE}\\)\\nfinal class ${SCENE_DELEGATE}: UIResponder, UIWindowSceneDelegate`));
  const objc = withSceneDelegate("#import \"AppDelegate.h\"\n", "ios/App/AppDelegate.mm");
  assert.match(objc, new RegExp(`@implementation ${SCENE_DELEGATE}[\\s\\S]*makeKeyAndVisible[\\s\\S]*@end\\n$`));
});

test("the RN app's Info.plist and AppDelegate: under the scheme's folder, else the only ones outside Pods", async () => {
  const { rnIosAppFiles } = await import("./app.ts");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const ios = mkdtempSync(join(tmpdir(), "rn2native-ios-"));
  for (const path of ["Shop/Info.plist", "Shop/AppDelegate.mm", "Pods/Foo/Info.plist", "Shop.xcodeproj/Info.plist"]) {
    mkdirSync(join(ios, path, ".."), { recursive: true });
    writeFileSync(join(ios, path), "");
  }
  assert.deepEqual(rnIosAppFiles(ios, "Shop"), { plist: join(ios, "Shop/Info.plist"), delegate: join(ios, "Shop/AppDelegate.mm") });
  assert.deepEqual(rnIosAppFiles(ios, "ShopDev"), { plist: join(ios, "Shop/Info.plist"), delegate: join(ios, "Shop/AppDelegate.mm") }, "a scheme named apart from its folder");
  mkdirSync(join(ios, "Widget"));
  writeFileSync(join(ios, "Widget/Info.plist"), "");
  assert.equal(rnIosAppFiles(ios, "ShopDev"), null, "two candidates: don't guess");
});
