import assert from "node:assert/strict";
import { test } from "node:test";

test("an RN build is reused only when it's newer than the checkout of the pinned commit", async () => {
  const { rnBuildCurrent } = await import("./app.ts");
  assert.equal(rnBuildCurrent(null, 100), false, "no build yet");
  assert.equal(rnBuildCurrent(99, 100), false, "built before HEAD moved: maybe from another commit");
  assert.equal(rnBuildCurrent(100, 100), false);
  assert.equal(rnBuildCurrent(101, 100), true);
});
