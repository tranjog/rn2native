import assert from "node:assert/strict";
import { test } from "node:test";

import { main } from "./main.ts";
import { fixtureProgress, loginProgress, restorableBackup, sessionFixture, shownGuides } from "./signin.ts";

const auth = {
  jwt: "header.payload.signature",
  jwtExpiresAt: 1790000000000,
  refreshToken: "refresh-1",
  user: {
    id: "34820",
    email: "test-user@example.com",
    firstName: "Test",
    lastName: "User",
    userPhone: null,
    userAccessLevel: "activeSubscriber",
    anatomicModel: "male",
    measurementSystem: "metric",
    usePicturesForMarketing: false,
    receiveMarketingEmails: true,
    reminderTime: "07:30",
    reminderMonday: true,
    reminderTuesday: null,
  },
};

test("the seeded session is what RN's login screen stores", () => {
  const fixture = sessionFixture(auth, { shownAppGuide: true, shownExerciseGuide: false });
  assert.equal(fixture.format, "rn2native-legacy-state/1");
  assert.equal(fixture.mmkv.user_token.value, "JWT header.payload.signature");
  assert.equal(fixture.mmkv.refresh_token.value, "refresh-1");
  assert.equal(fixture.mmkv.user_email.value, "test-user@example.com");
  const { user } = JSON.parse(fixture.mmkv.root.value);
  assert.equal(user.id, 34820);
  assert.equal(user.accessLevel, "activeSubscriber");
  assert.equal(user.phone, "");
  assert.equal(user.videoMode, "adaptive");
  assert.equal(user.shownAssessmentGuide, false);
  assert.equal(user.shownAppGuide, true);
  assert.equal(user.shownExerciseGuide, false);
  assert.deepEqual(user.reminders, { time: "07:30", monday: true, tuesday: false, wednesday: false, thursday: false, friday: false, saturday: false, sunday: false });
  assert.equal(user.jwtExpiresAt, 1790000000000);
});

test("shown guides come from the stored progress, none when it's missing or broken", () => {
  assert.deepEqual(shownGuides('{"user":{"shownAppGuide":true,"shownExerciseGuide":true}}'), { shownAppGuide: true, shownExerciseGuide: true });
  assert.deepEqual(shownGuides(undefined), { shownAppGuide: false, shownExerciseGuide: false });
  assert.deepEqual(shownGuides("{not json"), { shownAppGuide: false, shownExerciseGuide: false });
});

test("sign-in needs a device", () => {
  assert.equal(main(["app", "sign-in"]).output.status, "INVALID");
});

test("--backup takes only empty", () => {
  assert.equal(main(["app", "sign-in", "--device", "x", "--backup", "full"]).output.status, "INVALID");
});

test("RN's login reads the stored progress first, then the backup; with no backup, neither", () => {
  const seen = '{"user":{"shownAppGuide":true,"shownExerciseGuide":true},"manualProgress":[]}';
  const backup = '{"user":{"shownAppGuide":true,"shownExerciseGuide":false},"manualProgress":[]}';
  const reads: string[] = [];
  const read = (stored: string | undefined) => ({
    stored: () => (reads.push("stored"), stored),
    backup: () => (reads.push("backup"), backup),
  });
  assert.deepEqual(loginProgress(read(seen), false), { guides: { shownAppGuide: true, shownExerciseGuide: true } });
  assert.deepEqual(reads.splice(0), ["stored"]);
  assert.deepEqual(loginProgress(read(undefined), false), { guides: { shownAppGuide: true, shownExerciseGuide: false }, restored: backup });
  assert.deepEqual(reads.splice(0), ["stored", "backup"]);
  // A fresh device and an account with no backup: no guide is seen and nothing is restored.
  assert.deepEqual(loginProgress(read(seen), true), { guides: { shownAppGuide: false, shownExerciseGuide: false } });
  assert.deepEqual(reads, []);
});

test("on a device without progress, the Craft backup RN's login restores is seeded with the session", () => {
  const backup = '{"user":{"shownAppGuide":true,"shownExerciseGuide":false},"manualProgress":[]}';
  assert.equal(restorableBackup(backup), backup);
  // restoreProgress keeps only a document with `user` and a `manualProgress` array.
  assert.equal(restorableBackup('{"user":{}}'), undefined);
  assert.equal(restorableBackup('{"manualProgress":[]}'), undefined);
  assert.equal(restorableBackup("{not json"), undefined);
  assert.equal(restorableBackup(""), undefined);
  assert.equal(restorableBackup(null), undefined);
  const fixture = sessionFixture(auth, shownGuides(backup), backup) as { mmkv: Record<string, { value: string }> };
  assert.equal(fixture.mmkv.user_progress_34820.value, backup);
  assert.equal(JSON.parse(fixture.mmkv.root.value).user.shownAppGuide, true);
  // With stored progress, nothing is restored.
  assert.equal("user_progress_34820" in sessionFixture(auth, shownGuides(backup)).mmkv, false);
});

test("the session carries the installed build's lastVersionKey, so RN keeps root", () => {
  assert.deepEqual(sessionFixture(auth, shownGuides(undefined), undefined, "1.2.3").mmkv.lastVersionKey, { type: "string", value: "1.2.3" });
  assert.equal("lastVersionKey" in sessionFixture(auth, shownGuides(undefined), undefined, null).mmkv, false);
});

test("a fixture's progress: the document, empty (RN's missing file), or not held", () => {
  const doc = '{"user":{"shownAppGuide":true}}';
  assert.equal(fixtureProgress({ mmkv: { user_progress_34820: { value: doc } } }, 34820), doc);
  assert.equal(fixtureProgress({ mmkv: { user_progress_34820: { value: "" } } }, 34820), undefined);
  assert.equal(fixtureProgress({ mmkv: {} }, 34820), null);
  assert.equal(fixtureProgress({}, 34820), null);
});
