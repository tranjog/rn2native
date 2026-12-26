// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { redact, scrubDir } from "./account.ts";
import { launchFlow, nativeArtifact } from "./app.ts";
import { EMULATOR_BOOT_ARGS, localTime, lockState, networkValidated, parseAdbDevices, referenceModelFirst, parseSimctl, parseVersionName, platformOf, type Lock } from "./device.ts";
import { flowFixture, startsSignedOut } from "./flow.ts";
import { classifyFailure, failedSteps, maestroFailures } from "./maestro.ts";
import { main } from "./main.ts";

test("simulators and emulators are listed from simctl and adb", () => {
  const simctl = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [{ udid: "CB8DB497-7EB8-43DB-A5FB-B666BF5642DB", name: "iPhone 17", state: "Booted", isAvailable: true }],
      "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [{ udid: "X", name: "Watch", state: "Shutdown", isAvailable: true }],
    },
  });
  assert.deepEqual(parseSimctl(simctl), [{ platform: "ios", id: "CB8DB497-7EB8-43DB-A5FB-B666BF5642DB", name: "iPhone 17 (iOS 27.2)", available: true, booted: true }]);
  assert.deepEqual(parseAdbDevices("List of devices attached\nemulator-5554\tdevice\nemulator-5556\toffline\nR58M\tdevice\n"), ["emulator-5554"]);
  assert.equal(platformOf("CB8DB497-7EB8-43DB-A5FB-B666BF5642DB"), "ios");
  assert.equal(platformOf("Pixel_9_Pro"), "android");
  assert.equal(platformOf("emulator-5554"), "android");
});

test("a device lock is free, mine, taken, or stale after the agent timeout", () => {
  const now = Date.parse("2026-11-14T12:00:00Z");
  const lock = (holder: string, minutesAgo: number): Lock => ({ device: "d", holder, taken_at: new Date(now - minutesAgo * 60_000).toISOString() });
  assert.equal(lockState(null, "a", now, 60), "free");
  assert.equal(lockState(lock("a", 5), "a", now, 60), "mine");
  assert.equal(lockState(lock("b", 5), "a", now, 60), "taken");
  assert.equal(lockState(lock("b", 61), "a", now, 60), "stale");
});

test("logs and debug output lose the test account and token-like strings", () => {
  const text = 'inputText: "tester@example.com" then "pw-1234"; Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIzNDgyMCJ9abc.c2lnbmF0dXJlc2lnbmF0dXJl';
  const clean = redact(text, ["tester@example.com", "pw-1234"]);
  assert.ok(!clean.includes("tester@example.com") && !clean.includes("pw-1234") && !clean.includes("eyJhbGci") && !clean.includes("abcdefghijklmnop"), clean);
  assert.match(clean, /\[redacted:test-account\].*\[redacted:bearer-token\]/);
  const dir = mkdtempSync(join(tmpdir(), "rn2native-scrub-"));
  mkdirSync(join(dir, "debug"));
  writeFileSync(join(dir, "debug/commands.json"), '{"text":"pw-1234"}');
  writeFileSync(join(dir, "shot.png"), "pw-1234");
  scrubDir(dir, ["pw-1234"]);
  assert.equal(readFileSync(join(dir, "debug/commands.json"), "utf8"), '{"text":"[redacted:test-account]"}');
  assert.equal(readFileSync(join(dir, "shot.png"), "utf8"), "pw-1234", "binary files are left alone");
});

test("an assertion is the app's failure; a dead driver is INFRA", () => {
  const xml = `<testcase id="launch"><failure>Assertion is false: id: TabBar_Timeline is visible &amp; &quot;x&quot;</failure></testcase>`;
  assert.deepEqual(maestroFailures(xml), ['Assertion is false: id: TabBar_Timeline is visible & "x"']);
  // Healthy runs log failed driver status checks while the driver starts.
  assert.equal(classifyFailure(["Assertion is false: id: X is visible"], "Failed to connect to /127.0.0.1:58009"), "FAIL");
  assert.equal(classifyFailure(["Element not found: Id matching regex: X"], ""), "FAIL");
  assert.equal(classifyFailure(["io.grpc.StatusRuntimeException: UNAVAILABLE: io exception"], ""), "INFRA");
  assert.equal(classifyFailure([], "DeviceServerDiedException"), "INFRA");
  assert.equal(classifyFailure([], ""), "INFRA");
  const dir = mkdtempSync(join(tmpdir(), "rn2native-maestro-"));
  mkdirSync(join(dir, "flow"));
  writeFileSync(join(dir, "flow/commands-(flow).json"), JSON.stringify([{ metadata: { status: "COMPLETED" } }, { metadata: { status: "FAILED", error: { message: "Element not found: X" } } }]));
  assert.deepEqual(failedSteps(dir), ["Element not found: X"]);
});

test("flows, launch and build paths", () => {
  assert.equal(flowFixture("# fixture: signed-in\nappId: x\n---\n- launchApp\n"), "signed-in");
  assert.equal(flowFixture("appId: x\n---\n# fixture: later\n"), null);
  assert.match(launchFlow("com.example.myapp", ["Home_Screen", "notes.screen", "it's"]), /id: 'Home_Screen\|notes\\.screen\|it''s'\n {4}timeout: 120000/);
  assert.equal(nativeArtifact("ios", "e2e"), "ios/build/rn2native/e2e/Build/Products/Debug-iphonesimulator/MyApp.app");
  assert.equal(nativeArtifact("android", "release"), "android/app/build/outputs/apk/release/app-release-unsigned.apk");
  assert.equal(localTime(new Date(2026, 10, 7, 8, 5, 9)), "2026-11-07 08:05:09");
});

test("device commands never pick a device and install needs a transition", () => {
  for (const args of [["device", "prepare", "--platform", "ios"], ["device", "screenshot", "--device", "x"], ["app", "install", "--device", "x", "--app", "native"], ["flow", "run", "app-launch", "--app", "native"], ["probe", "pull", "--app", "native"]])
    assert.equal(main(args).exit, 64, args.join(" "));
  assert.equal(main(["device", "prepare", "--platform", "ios", "--device", "Pixel_9_Pro"]).exit, 64, "an Android id for iOS");
  assert.deepEqual([main(["flow", "status"]).exit, main(["flow", "status"]).output.failures[0].id], [4, "not-implemented"]);
  assert.equal(main(["app", "build", "--platform", "ios", "--app", "rn", "--variant", "release"]).output.failures[0].id, "not-implemented");
});

test("emulators boot cold: a Quick Boot snapshot would bring back an old app and its data", () => {
  assert.ok(EMULATOR_BOOT_ARGS.includes("-no-snapshot"));
  assert.ok(!EMULATOR_BOOT_ARGS.includes("-no-snapshot-save"), "-no-snapshot-save still loads the last snapshot");
  const gpu = EMULATOR_BOOT_ARGS.indexOf("-gpu");
  assert.equal(EMULATOR_BOOT_ARGS[gpu + 1], "host", "auto falls back to SwiftShader when started in the background");
});

test("a flow that clears the app's data first starts signed out", () => {
  const header = "appId: ${APP_ID}\nname: x\n---\n";
  assert.equal(startsSignedOut(`${header}- launchApp:\n    clearState: true\n    stopApp: true\n- tapOn:\n    id: A\n`), true);
  assert.equal(startsSignedOut(`${header}- launchApp:\n    stopApp: true\n`), false);
  assert.equal(startsSignedOut(`${header}- tapOn:\n    id: A\n- launchApp:\n    clearState: true\n`), false, "only the first command counts");
  assert.equal(startsSignedOut(`${header}- launchApp\n`), false);
});

test("an emulator is online when its active network is VALIDATED", () => {
  const dumpsys = (caps: string) =>
    `Active default network: 101\n  NetworkAgentInfo{network{101}  ni{WIFI CONNECTED} nc{[ Transports: WIFI Capabilities: ${caps} LinkUpBandwidth>=12000Kbps]}\n  NetworkAgentInfo{network{103}  nc{[ Transports: CELLULAR Capabilities: INTERNET&VALIDATED ]}`;
  assert.equal(networkValidated(dumpsys("NOT_METERED&INTERNET&VALIDATED&NOT_VPN")), true);
  assert.equal(networkValidated(dumpsys("NOT_METERED&INTERNET&NOT_VPN")), false, "only the active network counts");
  assert.equal(networkValidated("no networks"), null);
});

test("parseVersionName reads an installed package's versionName", () => {
  assert.equal(parseVersionName("Packages:\n  Package [com.example.myapp]:\n    versionCode=1 minSdk=26\n    versionName=1.2.3\n"), "1.2.3");
  assert.equal(parseVersionName("Unable to find package"), null);
});

test("devices of the RN reference's model come first, a twin before the reference device itself", () => {
  const d = (id: string, name: string) => ({ platform: "ios" as const, id, name, available: true, booted: false });
  const devices = [d("pro", "iPhone 18 Pro (iOS 27.2)"), d("ref", "iPhone 18 Pro Max (iOS 27.2)"), d("air", "iPhone Air (iOS 27.2)"), d("twin", "iPhone 18 Pro Max (iOS 27.0)")];
  assert.deepEqual(referenceModelFirst(devices, "ref").map((x) => x.id), ["twin", "ref", "pro", "air"]);
  assert.deepEqual(referenceModelFirst(devices, null).map((x) => x.id), ["pro", "ref", "air", "twin"]);
  assert.deepEqual(referenceModelFirst(devices, "gone").map((x) => x.id), ["pro", "ref", "air", "twin"]);
});
