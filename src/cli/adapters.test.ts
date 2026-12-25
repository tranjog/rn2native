import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type AdapterInput, BUILT_IN, adapterFor, commandAdapter } from "./adapters.ts";
import { readOnlyChanges, resolve, upgradeAgents } from "./agent.ts";
import { UsageError } from "./result.ts";

const skillDir = mkdtempSync(join(tmpdir(), "skill-"));
writeFileSync(join(skillDir, "SKILL.md"), "# Review\nReview the packet.\n");
const input = (over: Partial<AdapterInput> = {}): AdapterInput => ({ model: "m", skill: "port-review", skillDir, toolSet: "read-only", prompt: "review it", dir: "/run", attachments: [], ...over });

test("claude limits a read-only role's tools and carries the skill as a system prompt", () => {
  const readOnly = BUILT_IN.claude.command(input({ model: "claude-sonnet-5-6" }));
  assert.deepEqual(readOnly.slice(0, 8), ["claude", "-p", "--model", "claude-sonnet-5-6", "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk"]);
  assert.equal(readOnly[readOnly.indexOf("--append-system-prompt") + 1], "# Review\nReview the packet.\n");
  assert.equal(readOnly.at(-1), "review it");
  const write = BUILT_IN.claude.command(input({ toolSet: "write", attachments: ["/a/shot.png"] }));
  assert.ok(write.includes("Read,Grep,Glob,Edit,Write,Bash") && write.includes("bypassPermissions"));
  assert.match(write.at(-1) ?? "", /review it\n\nAttached files \(read them\):\n- \/a\/shot\.png/);
});

test("codex enforces the tool set with its sandbox and leads the prompt with the skill", () => {
  const readOnly = BUILT_IN.codex.command(input({ attachments: ["/a/shot.png", "/a/notes.txt"] }));
  assert.equal(readOnly[readOnly.indexOf("--sandbox") + 1], "read-only");
  assert.deepEqual(readOnly.filter((_, i) => readOnly[i - 1] === "--image"), ["/a/shot.png"]);
  assert.match(readOnly.at(-1) ?? "", /^Follow this skill[\s\S]*# Review[\s\S]*---\n\nreview it/);
  assert.equal(BUILT_IN.codex.command(input({ toolSet: "write" })).includes("workspace-write"), true);
});

test("pi attaches files with @ and invokes the skill by name", () => {
  const command = BUILT_IN.pi.command(input({ model: "openrouter/z-ai/glm-5.3-flash", attachments: ["/a/r.png"] }));
  assert.deepEqual(command.slice(-3), ["--", "@/a/r.png", "/skill:port-review review it"]);
  assert.ok(command.includes("read,grep,find,ls"));
  assert.equal(BUILT_IN.pi.provider("openrouter/z-ai/glm-5.3-flash"), "openrouter");
});

test("a command adapter fills its template; unknown adapters are usage errors", () => {
  const cursor = commandAdapter("cursor", { command: ["cursor-agent", "-p", "--model", "{model}", "{task}", "{attachments...}"], tools: { write: "all" }, enforcement: "none" });
  const command = cursor.command(input({ model: "gpt-6", attachments: ["/a/x.png"] }));
  assert.deepEqual(command.slice(0, 4), ["cursor-agent", "-p", "--model", "gpt-6"]);
  assert.match(command[4], /# Review[\s\S]*review it$/);
  assert.equal(command[5], "/a/x.png");
  assert.equal(cursor.enforcement, "none");
  assert.throws(() => adapterFor("nope"), UsageError);
  assert.throws(() => commandAdapter("empty", { command: [] }), UsageError);
});

test("roles pick their adapter, else the default; a /1 template still runs as written", () => {
  const agents = upgradeAgents({
    schema: "rn2native-agents/2",
    default_adapter: "claude",
    roles: { worker: { model: "claude-sonnet-5-6", tools: "write" }, reviewer: { adapter: "codex", model: "gpt-6", tools: "read-only" }, odd: { model: "x", tools: "all" } },
    skills: { "port-implement": "worker", "port-review": "reviewer", "port-plan": "odd" },
  });
  assert.deepEqual([resolve(agents, "port-implement", undefined, "go").adapter, resolve(agents, "port-review", undefined, "go").adapter], ["claude", "codex"]);
  assert.equal(resolve(agents, "port-review", undefined, "go").enforcement, "sandbox");
  assert.throws(() => resolve(agents, "port-plan", undefined, "go"), UsageError);
  const legacy = upgradeAgents({
    schema: "rn2native-agents/1",
    harness: { command: ["pi", "--model", "{model}", "--skill", "{skill}", "--print", "--", "/skill:{name} {prompt}"] },
    tools: { "read-only": "read,grep,find,ls" },
    roles: { vision: { model: "openrouter/g/x", tools: "read-only" } },
    skills: { "port-vision": "vision" },
  });
  const { command } = resolve(legacy, "port-vision", undefined, "compare", undefined, ["/a/r.png"]);
  assert.deepEqual([command[0], command.at(-3), command.at(-2), command.at(-1)], ["pi", "--", "@/a/r.png", "/skill:port-vision compare"]);
  assert.ok(command[4].endsWith("skills/port-vision"));
});

test("a read-only run's changes: new status lines or a moved HEAD, evidence aside", () => {
  assert.deepEqual(readOnlyChanges("abc\n M a.swift", "abc\n M a.swift"), []);
  assert.deepEqual(readOnlyChanges("abc\n M a.swift", "abc\n M a.swift\n?? b.kt"), ["?? b.kt"]);
  assert.deepEqual(readOnlyChanges("aaaaaaaaaa", "bbbbbbbbbb"), ["HEAD moved aaaaaaaa → bbbbbbbb"]);
});

test("doctor checks the CLI of every adapter the roles use", async () => {
  const { agentTools } = await import("./doctor.ts");
  const tools = agentTools(
    upgradeAgents({
      schema: "rn2native-agents/2",
      default_adapter: "claude",
      adapters: { cursor: { command: ["cursor-agent", "-p", "{task}"] } },
      roles: { a: { model: "m", tools: "write" }, b: { adapter: "codex", model: "m", tools: "read-only" }, c: { adapter: "cursor", model: "m", tools: "read-only" }, d: { transport: "x", model: "m" } },
      skills: {},
    }),
  );
  assert.deepEqual(tools.map((t) => t.name), ["claude", "codex", "cursor-agent"]);
});
