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
