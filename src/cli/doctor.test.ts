// node --test "src/cli/doctor.test.ts"
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { doctor, miseToml, satisfies, tools } from "./doctor.ts";

test("a required version: a prefix, or a minimum major with +", () => {
  assert.ok(satisfies("24.22.3", "24"));
  assert.ok(!satisfies("26.1.0", "24"));
  assert.ok(satisfies("26.1.0", "24+"));
  assert.ok(satisfies("24.0.0", "24+"));
  assert.ok(!satisfies("22.9.0", "24+"));
  assert.ok(satisfies("1.0.0", null));
});

test("before rn2native new: the skeleton's pins, and Node 24 or later", () => {
  const empty = mkdtempSync(join(tmpdir(), "doctor-"));
  assert.match(miseToml(empty), /ktlint = "/, "the versions a new project will pin");
  const node = tools({ node: "24" }, false).find((tool) => tool.name === "node")!;
  assert.equal(node.required, "24+");
  assert.equal(tools({ node: "24" }, true).find((tool) => tool.name === "node")!.required, "24");
  writeFileSync(join(empty, "mise.toml"), '[tools]\nktlint = "1.2.3"\n');
  assert.match(miseToml(empty), /ktlint = "1\.2\.3"/, "a project's own mise.toml wins");
});

test("a pinned tool mise can't run is missing, not mise's own version", () => {
  const ktlint = tools({ ktlint: "0.0.1" }, true).find((tool) => tool.name === "ktlint")!;
  assert.deepEqual(ktlint.probe.slice(0, 4), ["mise", "exec", "ktlint@0.0.1", "--"]);
  const result = doctor([{ ...ktlint, probe: ["sh", "-c", "echo 'mise 2026.11.12'; exit 1"] }]);
  assert.equal(result.failures.find((f) => f.id.startsWith("tool-"))?.id, "tool-missing");
});
