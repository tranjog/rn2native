// node --test "src/scaffolder/*.test.ts"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tool } from "../home.ts";
import { FIXTURE } from "../testing.ts";
import { FEATURE_ID, REGISTRY, addRoutes, addSwiftFeature, featureRoutes, names, plan } from "./scaffold.ts";

test("a feature id names the module on both platforms", () => {
  assert.deepEqual(names("auth.forgot-password", "com.example", ":data", "Shop"), {
    __feature__: "auth.forgot-password",
    __Name__: "AuthForgotPassword",
    __module__: "auth-forgot-password",
    __package__: "authforgotpassword",
    __namespace_path__: "com/example",
    __namespace__: "com.example",
    __data_module__: ":data",
    __Prefix__: "Shop",
  });
  // Without them, the namespace and the prefix are the project's (.rn2native/config.json "app").
  assert.equal(names("timeline.index").__namespace__, "com.example.myapp");
  assert.equal(names("timeline.index").__Prefix__, "MyApp");
  assert.ok(FEATURE_ID.test("timeline.index"));
  assert.ok(!FEATURE_ID.test("Today.Index") && !FEATURE_ID.test("today") && !FEATURE_ID.test("today..index"));
});

test("Package.swift keeps its feature list sorted, with swift-format's commas", () => {
  const empty = 'let features: [String] = [\n    // port-scaffold: features\n]\n';
  const one = addSwiftFeature(empty, "TimelineIndex");
  assert.equal(one, 'let features: [String] = [\n    // port-scaffold: features\n    "TimelineIndex"\n]\n');
  assert.equal(
    addSwiftFeature(one, "AuthLogin"),
    'let features: [String] = [\n    // port-scaffold: features\n    "AuthLogin",\n    "TimelineIndex",\n]\n',
  );
  assert.equal(addSwiftFeature(one, "TimelineIndex"), one, "adding twice changes nothing");
  assert.throws(() => addSwiftFeature("let x = 1\n", "A"), /port-scaffold: features/);
});

test("the feature template has the same parts on both platforms", () => {
  const ios = plan("feature", "ios", "timeline.index").map(([, to]) => to);
  const android = plan("feature", "android", "timeline.index").map(([, to]) => to);
  assert.ok(ios.includes("ios/Modules/Sources/Features/TimelineIndex/TimelineIndexModel.swift"));
  assert.ok(ios.includes("ios/Modules/Tests/Features/TimelineIndexSnapshots/TimelineIndexSnapshots.swift"));
  assert.ok(android.includes("android/feature/timeline-index/src/main/kotlin/com/example/myapp/feature/timelineindex/TimelineIndexViewModel.kt"));
  assert.ok(android.includes("android/feature/timeline-index/src/test/kotlin/com/example/myapp/feature/timelineindex/TimelineIndexSnapshotTest.kt"));
  assert.ok([...ios, ...android].every((path) => !path.includes("__")), "every placeholder is replaced");
});

test("a feature's routes come from its manifest screens, and both registries get them", () => {
  assert.deepEqual(featureRoutes("timeline.index"), ["timelineIndex"]);
  assert.deepEqual(featureRoutes("app.importer"), []);
  assert.deepEqual(featureRoutes("not.a-feature"), []);
  for (const platform of ["ios", "android"] as const) {
    const registry = readFileSync(join(FIXTURE, REGISTRY[platform]), "utf8");
    const one = addRoutes(registry, platform, names("timeline.index"), ["timelineIndex"]);
    const two = addRoutes(one, platform, names("auth.intro"), ["intro"]);
    assert.ok(two.includes(platform === "ios" ? 'case "timelineIndex":\n            return AnyView(TimelineIndexView(environment: environment))' : '"timelineIndex" -> { environment -> TimelineIndexRoute(environment) }'));
    const imports = two.split("\n").filter((line) => /^import .*(Intro|TimelineIndex)/.test(line));
    assert.deepEqual(imports, [...imports].sort(), "feature imports stay sorted");
    assert.equal(imports.length, 2);
    if (platform === "android") {
      const all = two.split("\n").filter((line) => line.startsWith("import "));
      assert.deepEqual(all, [...all].sort(), "ktlint: one sorted import list");
      assert.ok(two.indexOf(all.at(-1)!) < two.indexOf("// port-scaffold: imports"), "ktlint: no comment inside the import list");
      assert.ok(two.includes("(environment) }\n\n            else -> null"), "ktlint: a blank line after each branch");
    } else {
      // swift-format's own form: the marker, then the whole import list sorted.
      const all = two.split("\n").filter((line) => line.startsWith("import "));
      assert.deepEqual(all, [...all].sort(), "swift-format: one sorted import list");
      assert.ok(two.indexOf("// port-scaffold: imports") < two.indexOf(all[0]), "swift-format: the marker above the imports");
      assert.ok(two.indexOf("import AuthIntroFeature") < two.indexOf("import Core"));
    }
  }
});

test("--routes is only for a feature the manifest doesn't have", () => {
  const scaffold = (...args: string[]) => spawnSync(tool("scaffold"), ["apply", "feature", ...args], { encoding: "utf8", cwd: FIXTURE });
  const manifestFeature = scaffold("timeline.index", "--platform", "ios", "--routes", "timelineIndex");
  assert.equal(manifestFeature.status, 64);
  assert.match(JSON.parse(manifestFeature.stdout).failures[0].message, /--routes is for a feature the manifest doesn't have/);
  assert.equal(scaffold("template.check", "--platform", "ios", "--routes").status, 64);
});

test("a feature's screens are read as a one-line list or a block list; a project without a manifest has none", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "rn2native-routes-"));
  assert.deepEqual(featureRoutes("login.index", root), [], "no manifest");
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "shared/test-ids"), { recursive: true });
  writeFileSync(join(root, "shared/test-ids/test-ids.json"), JSON.stringify({ screens: { Login: { routes: ["Login", "SignIn"] }, Home: { routes: ["Home"] } } }));
  writeFileSync(
    join(root, "docs/parity-manifest.yaml"),
    "features:\n  - feature: login.index\n    screens:\n      - Login\n    risk: normal\n  - feature: home.index\n    screens: [Home]\n    risk: normal\n",
  );
  assert.deepEqual(featureRoutes("login.index", root), ["Login", "SignIn"]);
  assert.deepEqual(featureRoutes("home.index", root), ["Home"]);
});
