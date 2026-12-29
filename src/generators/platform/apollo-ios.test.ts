// node --test "src/generators/platform/apollo-ios.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { apolloVersion, cacheDir, codegenPackage } from "./apollo-ios.ts";

const project = (resolved: Record<string, string[]>) => {
  const root = mkdtempSync(join(tmpdir(), "apollo-version-"));
  for (const [dir, pins] of Object.entries(resolved)) {
    mkdirSync(join(root, dir), { recursive: true });
    const entries = pins.map((pin) => {
      const [location, version] = pin.split("@");
      return { identity: location.split("/").pop()!.replace(/\.git$/, ""), kind: "remoteSourceControl", location, state: { version } };
    });
    writeFileSync(join(root, dir, "Package.resolved"), JSON.stringify({ pins: entries, version: 3 }));
  }
  return root;
};

test("the Apollo version is the one the iOS package pins", () => {
  const root = project({ "ios/Modules": ["https://github.com/apollographql/apollo-ios.git@2.6.1", "https://github.com/pointfreeco/swift-snapshot-testing@1.18.0"] });
  assert.equal(apolloVersion(root), "2.6.1");
  assert.equal(apolloVersion(root, "2.4.0"), "2.4.0", "the config's apollo_version wins");
});

test("no pin, or two different ones, asks for apollo_version", () => {
  assert.throws(() => apolloVersion(project({ "ios/Modules": ["https://github.com/pointfreeco/swift-snapshot-testing@1.18.0"] })), /no Apollo iOS version found/);
  const two = project({ "ios/Modules": ["https://github.com/apollographql/apollo-ios.git@2.6.1"], "ios/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm": ["https://github.com/apollographql/apollo-ios@2.5.0"] });
  assert.throws(() => apolloVersion(two), /pins Apollo iOS at 2\.6\.1 and 2\.5\.0|pins Apollo iOS at 2\.5\.0 and 2\.6\.1/);
  const built = project({ "ios/Modules": ["https://github.com/apollographql/apollo-ios.git@2.6.1"], "ios/Modules/.build/checkouts/x": ["https://github.com/apollographql/apollo-ios.git@1.0.0"] });
  assert.equal(apolloVersion(built), "2.6.1", "build folders' checkouts don't count");
});

test("the codegen package depends on apollo-ios-codegen at exactly that version", () => {
  const files = codegenPackage("2.6.1");
  assert.match(files["Package.swift"], /apollo-ios-codegen\.git", exact: "2\.6\.1"/);
  assert.match(files["Sources/rn2native-apollo-ios/main.swift"], /Data\("usage: [^"]*\\n"\.utf8\)/, "Swift gets an escaped newline, not a line break");
});

test("the cache is the user's, never rn2native's install folder", () => {
  assert.equal(cacheDir({ RN2NATIVE_CACHE: "/c" }), "/c");
  assert.equal(cacheDir({ XDG_CACHE_HOME: "/x" }), "/x/rn2native");
});
