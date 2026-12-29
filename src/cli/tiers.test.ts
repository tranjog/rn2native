// node --test "src/cli/tiers.test.ts"
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { TOOL } from "../home.ts";
import { type AgentsConfig, adapterOf, mergeAgents, modelLabel, resolve } from "./agent.ts";
import { agentOf, detectedAgent, launchedFrom } from "./harnesses.ts";

const defaults = (): AgentsConfig => JSON.parse(readFileSync(join(TOOL, "defaults/agents.json"), "utf8"));
const flag = (command: string[], name: string) => (command.includes(name) ? command[command.indexOf(name) + 1] : null);

test("the defaults name no agent and no model, only tiers", () => {
  const text = readFileSync(join(TOOL, "defaults/agents.json"), "utf8");
  assert.doesNotMatch(text, /"model"|default_adapter|claude|codex|gpt|sonnet|opus/i);
  for (const role of Object.values(defaults().roles)) assert.match(role.tier!, /^(strong|balanced|fast)$/);
});

test("each built-in agent picks a tier's model by its own version-free names", () => {
  const on = (adapter: string, role: string) => resolve({ ...defaults(), default_adapter: adapter }, "port-plan", role, "task").command;
  assert.equal(flag(on("claude", "reasoner"), "--model"), null, "strong: Claude Code's own default model");
  assert.equal(flag(on("claude", "worker"), "--model"), "sonnet");
  assert.equal(flag(on("claude", "panel-voter-b"), "--model"), "haiku");
  assert.equal(flag(on("codex", "reasoner"), "--model"), null, "Codex's own default model");
  assert.equal(flag(on("codex", "reasoner"), "-c"), 'model_reasoning_effort="high"');
  assert.equal(flag(on("codex", "panel-voter-b"), "-c"), 'model_reasoning_effort="low"');
});

test("pi has no default model: the project maps its tiers, else it asks", () => {
  const pi = { ...defaults(), default_adapter: "pi" };
  assert.throws(() => resolve(pi, "port-plan", "reasoner", "task"), /pi has no model for role reasoner's tier \(strong\)/);
  const mapped = mergeAgents(defaults(), { schema: "rn2native-agents/2", default_adapter: "pi", roles: {}, skills: {}, tiers: { pi: { strong: "openrouter/vendor/big" } } } as AgentsConfig);
  assert.equal(flag(resolve(mapped, "port-plan", "reasoner", "task").command, "--model"), "openrouter/vendor/big");
});

test("a pinned model still wins over the tier", () => {
  const pinned = mergeAgents(defaults(), { schema: "rn2native-agents/2", default_adapter: "claude", roles: { worker: { model: "my-exact-model" } }, skills: {} } as AgentsConfig);
  assert.equal(flag(resolve(pinned, "port-implement", undefined, "task").command, "--model"), "my-exact-model");
  assert.equal(pinned.roles.worker.tools, "write", "a project's role merges into the default one");
});

test("the agent: the role's, the project's, else the one rn2native was started from", () => {
  const config = { ...defaults(), default_adapter: "codex" };
  assert.equal(adapterOf(config, { adapter: "pi" }, () => "claude"), "pi");
  assert.equal(adapterOf(config, {}, () => "claude"), "codex");
  assert.equal(adapterOf(defaults(), {}, () => "claude"), "claude");
  assert.equal(adapterOf(defaults(), {}, () => null), null);
  assert.equal(modelLabel({ ...defaults(), default_adapter: "claude" }, "worker"), "claude:sonnet@balanced");
});

test("the launching agent is found among the ancestor processes, even as a node script", () => {
  assert.equal(agentOf("/opt/homebrew/bin/codex exec --json"), "codex");
  assert.equal(agentOf("node /usr/local/lib/node_modules/pi/dist/pi.js --print"), "pi");
  assert.equal(agentOf("/bin/zsh -l"), null);
  const tree: Record<number, { ppid: number; args: string }> = { 40: { ppid: 30, args: "/bin/bash -c rn2native start" }, 30: { ppid: 20, args: "/Users/x/.local/bin/claude" }, 20: { ppid: 1, args: "-zsh" } };
  assert.equal(launchedFrom(40, (pid) => tree[pid] ?? null), "claude");
  assert.equal(launchedFrom(20, (pid) => tree[pid] ?? null), null, "a plain terminal");
  assert.equal(detectedAgent(null, ["codex"]), "codex", "else the only one installed");
  assert.equal(detectedAgent(null, ["codex", "pi"]), null, "several: the operator chooses");
});

test("the example configs: Claude Code and Codex run every skill as they are; pi's asks for its models", () => {
  const example = (name: string) => mergeAgents(defaults(), JSON.parse(readFileSync(join(TOOL, "examples/agents", `${name}.json`), "utf8")));
  for (const name of ["claude", "codex"]) for (const skill of Object.keys(defaults().skills)) assert.ok(resolve(example(name), skill, undefined, "task").command.length, `${name} ${skill}`);
  assert.throws(() => resolve(example("openrouter-pi"), "port-plan", undefined, "task"), /pi has no model/);
  const mixed = example("mixed");
  assert.equal(resolve(mixed, "port-review", undefined, "task").adapter, "codex");
  assert.equal(resolve(mixed, "port-implement", undefined, "task").adapter, "claude");
});

test("Cursor, opencode and Grok: their own model unless a tier names one; edits only for write roles", () => {
  const run = (adapter: string, role: string) => resolve({ ...defaults(), default_adapter: adapter }, "port-plan", role, "task").command;
  const cursorWrite = run("cursor", "worker");
  assert.deepEqual(cursorWrite.slice(0, 3), ["cursor-agent", "-p", "--force"]);
  assert.ok(!run("cursor", "reviewer").includes("--force"), "a read-only role only gets proposals");
  assert.equal(flag(cursorWrite, "--model"), null);
  assert.deepEqual(run("opencode", "worker").slice(0, 2), ["opencode", "run"]);
  assert.ok(run("grok", "worker").includes("--always-approve"));
  assert.ok(!run("grok", "reviewer").includes("--always-approve"));
  assert.equal(flag(run("grok", "worker"), "--output-format"), "plain");
  const mapped = mergeAgents(defaults(), { schema: "rn2native-agents/2", default_adapter: "opencode", roles: {}, skills: {}, tiers: { opencode: { balanced: "anthropic/some-model" } } } as AgentsConfig);
  assert.equal(flag(resolve(mapped, "port-implement", undefined, "task").command, "--model"), "anthropic/some-model");
  assert.equal(agentOf("/usr/local/bin/cursor-agent -p"), "cursor");
});
