import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { driverDiedIn, foreignDialogIn, showsForeignSystemDialog, sweepScratchTmp, withScratchTmp } from "./maestro.ts";

test("another app's ANR dialog in Maestro's hierarchy is the device's trouble, our own app's isn't", () => {
  const debug = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "rn2native-maestro-"));
    mkdirSync(join(dir, "Flow [1_2 Login]", "screen-hierarchy"), { recursive: true });
    writeFileSync(join(dir, "Flow [1_2 Login]", "screen-hierarchy", "step-007.json"), `{ "attributes": { "text" : "${text}" } }`);
    return dir;
  };
  assert.equal(showsForeignSystemDialog(debug("Pixel Launcher isn't responding")), true);
  assert.equal(showsForeignSystemDialog(debug("System UI keeps stopping")), true);
  assert.equal(showsForeignSystemDialog(debug("My App isn't responding")), false, "the app under test's ANR is its own failure");
  assert.equal(showsForeignSystemDialog(debug("LET'S GO!")), false);
  assert.equal(showsForeignSystemDialog("/no/such/dir"), false);
});

test("a driver that died under a running step is the device's trouble", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-maestro-"));
  writeFileSync(join(dir, "maestro.log"), "INFO Failed to connect to /127.0.0.1:7001\nINFO Input text RUNNING\n");
  assert.equal(driverDiedIn(dir), false, "a healthy start logs Failed to connect");
  writeFileSync(join(dir, "maestro.log"), "ERROR maestro.android.DeviceServerDiedException: Device server died during 'inputText'\n");
  assert.equal(driverDiedIn(dir), true);
  assert.equal(driverDiedIn("/no/such/dir"), false);
});

test("withScratchTmp points TMPDIR and the JVM's temp dir at a directory it removes afterwards", () => {
  let seen = "";
  const out = withScratchTmp({ MAESTRO_OPTS: "-Xmx1g" }, (env) => {
    seen = env.TMPDIR ?? "";
    assert.ok(existsSync(seen));
    assert.equal(env.MAESTRO_OPTS, `-Xmx1g -Djava.io.tmpdir=${seen.replace(/\/$/, "")}`);
    writeFileSync(join(seen, "maestro_xctestrunner_xcodebuild_output1"), "x");
    return 7;
  });
  assert.equal(out, 7);
  assert.ok(seen && !existsSync(seen));
});

test("withScratchTmp removes its directory when the body throws", () => {
  let seen = "";
  assert.throws(() =>
    withScratchTmp({}, (env) => {
      seen = env.TMPDIR ?? "";
      assert.equal(env.MAESTRO_OPTS, `-Djava.io.tmpdir=${seen.replace(/\/$/, "")}`);
      throw new Error("driver died");
    }),
  );
  assert.ok(seen && !existsSync(seen));
});

test("sweepScratchTmp removes idle scratch dirs the driver recreated, not live or recent ones", () => {
  const base = mkdtempSync(join(tmpdir(), "rn2native-sweep-test-"));
  const now = Date.now();
  const make = (name: string, ageMinutes: number) => {
    const logs = join(base, name, "maestro_xctestrunner_xcodebuild_output1", "Logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "LogStoreManifest.plist"), "x");
    const then = new Date(now - ageMinutes * 60 * 1000);
    for (const path of [join(logs, "LogStoreManifest.plist"), logs, join(logs, ".."), join(base, name)]) utimesSync(path, then, then);
  };
  make("rn2native-scratch-tmp-idle", 30);
  make("rn2native-scratch-tmp-recent", 2);
  make("rn2native-scratch-tmp-live", 30);
  make("other-dir", 30);
  sweepScratchTmp(base, now, "xcodebuild test-without-building -xctestrun /T/rn2native-scratch-tmp-live/x.xctestrun");
  assert.ok(!existsSync(join(base, "rn2native-scratch-tmp-idle")));
  assert.ok(existsSync(join(base, "rn2native-scratch-tmp-recent")));
  assert.ok(existsSync(join(base, "rn2native-scratch-tmp-live")));
  assert.ok(existsSync(join(base, "other-dir")));
});

test("only another app's ANR dialog is the device's trouble, whatever the app under test is called", () => {
  assert.equal(foreignDialogIn('"text" : "Pixel Launcher isn\'t responding"', "Example"), true);
  assert.equal(foreignDialogIn('"text" : "Example isn\'t responding"', "Example"), false);
  assert.equal(foreignDialogIn('"text" : "Example keeps stopping"', "example"), false);
  assert.equal(foreignDialogIn('"text" : "Continue"', "Example"), false);
});
