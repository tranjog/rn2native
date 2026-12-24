import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { checkFlow } from "../mmcli/tests.ts";
import { unknownCommands } from "./maestro-commands.ts";

const ROOT = resolve(import.meta.dirname, "../..");

test("a flow's unknown Maestro commands are found, nested ones too", () => {
  // auth.login sign-in-request was locked with `delay`, which Maestro refuses before any step.
  const flow = "appId: x\n---\n- launchApp\n- pressKey: Enter\n- delay: 1000\n- takeScreenshot: s\n";
  assert.deepEqual(unknownCommands(flow), [{ name: "delay", line: 5 }]);
  assert.deepEqual(checkFlow(flow, "f.yaml", ["s"]).map((f) => [f.id, f.line ?? null]), [["flow-command", 5]]);
  const nested = "appId: x\nonFlowStart:\n  - sleep: 1\n---\n- runFlow:\n    when:\n      visible:\n        id: A_Screen\n    commands:\n      - tapOn:\n          id: A_Button\n      - wait: 2\n- retry:\n    maxRetries: 2\n    commands:\n      - back\n";
  assert.deepEqual(unknownCommands(nested)?.map((c) => c.name), ["sleep", "wait"]);
  assert.equal(unknownCommands("- launchApp\n"), null, "a flow is a config document and a command list");
  assert.deepEqual(checkFlow("appId: x\n---\n- launchApp\n- waitForAnimationToEnd:\n    timeout: 1000\n- takeScreenshot: s\n", "f.yaml", ["s"]), []);
});

test("every flow in shared/e2e uses only commands Maestro has", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith(".yaml") && entry.name !== "config.yaml" ? [join(dir, entry.name)] : [],
    );
  const flows = walk(join(ROOT, "shared/e2e"));
  assert.ok(flows.length > 10);
  for (const flow of flows) assert.deepEqual(unknownCommands(readFileSync(flow, "utf8")), [], flow);
});
