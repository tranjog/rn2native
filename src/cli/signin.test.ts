import assert from "node:assert/strict";
import { test } from "node:test";

import { main } from "./main.ts";
import { Stop } from "./result.ts";
import { signInOutcome } from "./signin.ts";

test("sign-in needs a device", () => {
  assert.equal(main(["app", "sign-in"]).output.status, "INVALID");
});

test("--backup takes only empty", () => {
  assert.equal(main(["app", "sign-in", "--device", "x", "--backup", "full"]).output.status, "INVALID");
});

test("without a sign-in hook, sign-in is BLOCKED and says what's missing", () => {
  const out = main(["app", "sign-in", "--device", "x"]).output;
  assert.equal(out.status, "BLOCKED");
  assert.match(out.failures[0].message, /\.rn2native\/hooks\/sign-in/);
});

const stopOf = (fn: () => unknown): Stop => {
  try {
    fn();
  } catch (error) {
    if (error instanceof Stop) return error;
    throw error;
  }
  assert.fail("expected a Stop");
};

test("the hook's seed is what gets seeded, with its data reported", () => {
  const seed = { schema: "rn2native-storage/1", kind: "mmkv", stores: { "mmkv.default": { token: { type: "string", value: "t" } } } };
  assert.deepEqual(signInOutcome({ seed, data: { user_id: 7 }, secrets: ["t"] }, []), { seed, data: { user_id: 7 } });
});

test("a refused account is FAIL, an unreachable server INFRA, a missing seed INFRA; secrets are redacted", () => {
  const refused = stopOf(() => signInOutcome({ failure: { status: "FAIL", message: "bad password hunter2" } }, ["hunter2"]));
  assert.equal(refused.status, "FAIL");
  assert.equal(refused.failure.id, "sign-in-rejected");
  assert.doesNotMatch(refused.failure.message, /hunter2/);
  const tokenLeak = stopOf(() => signInOutcome({ failure: { status: "INFRA", message: "timeout for jwt-abc" }, secrets: ["jwt-abc"] }, []));
  assert.deepEqual([tokenLeak.status, tokenLeak.failure.id], ["INFRA", "sign-in-failed"]);
  assert.doesNotMatch(tokenLeak.failure.message, /jwt-abc/);
  assert.equal(stopOf(() => signInOutcome({}, [])).status, "INFRA");
});
