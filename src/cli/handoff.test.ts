import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type AgentsConfig, agentRun } from "./agent.ts";
import { HANDOFF_ENV, type LoggedCommand, judge, logCommand, readLog } from "./handoff.ts";
import { result } from "./result.ts";
import { ROOT, run } from "./util.ts";

const entry = (command: string, status: LoggedCommand["status"], data: Record<string, unknown> = {}, failures: LoggedCommand["failures"] = []): LoggedCommand => ({
  at: "2026-11-15T10:00:00Z",
  command,
  status,
  failures,
  data,
});
const exists = () => true;

test("a workflow skill passes only when its defining command passed", () => {
  const plan = judge("port-plan", [entry("plan start", "PASS"), entry("plan check", "FAIL"), entry("plan check", "PASS", { commit: "abc" })], exists)!;
  assert.equal(plan.status, "PASS");
  assert.deepEqual([plan.handoff.schema, plan.handoff.command, plan.handoff.commit], ["rn2native-handoff/1", "plan check", "abc"]);

  const chat = judge("port-plan", [], exists)!;
  assert.deepEqual([chat.status, chat.failures[0].id], ["FAIL", "skill-not-completed"], "a chat reply with no rn2native command fails (the #33 run)");
  assert.match(chat.failures[0].message, /ran no rn2native command/);

  const unfinished = judge("port-tests", [entry("tests start", "PASS"), entry("tests check", "FAIL")], exists)!;
  assert.deepEqual([unfinished.status, unfinished.failures[0].id], ["FAIL", "skill-not-completed"]);
});

test("a port that stops at a BLOCKED gate hands off BLOCKED with the gate's reason", () => {
  const blocked = judge("port-implement", [entry("checkpoint start", "PASS"), entry("gate", "BLOCKED", {}, [{ id: "reference-uncaptured", message: "no RN capture" }])], exists)!;
  assert.deepEqual([blocked.status, blocked.failures[0].id, blocked.handoff.command], ["BLOCKED", "reference-uncaptured", "gate"]);

  const committed = judge("port-implement", [entry("checkpoint commit", "PASS", { commit: "abc", next_checkpoint: null }), entry("pr open", "BLOCKED", {}, [{ id: "other-platform-pending", message: "" }])], exists)!;
  assert.equal(committed.status, "PASS", "a committed checkpoint is the handoff even when pr open waits for the other platform");
});

test("an escalation wins, dry runs complete nothing, and a reported commit must exist", () => {
  const escalated = judge("port-implement", [entry("checkpoint commit", "PASS"), entry("escalate", "PASS", { reason: "no-progress", url: "https://example.test/pr/1" })], exists)!;
  assert.deepEqual([escalated.status, escalated.failures[0].id], ["BLOCKED", "escalated"]);
  assert.match(escalated.failures[0].message, /no-progress/);

  const dry = judge("port-implement", [entry("escalate", "PASS", { dry_run: true }), entry("pr open", "PASS", { dry_run: true })], exists)!;
  assert.deepEqual([dry.status, dry.failures[0].id], ["FAIL", "skill-not-completed"]);

  const forged = judge("port-plan", [entry("plan check", "PASS", { commit: "f00d" })], () => false)!;
  assert.deepEqual([forged.status, forged.failures[0].id], ["FAIL", "handoff-unverified"]);

  assert.equal(judge("port-review", [], exists), null, "skills checked by their caller aren't judged here");
});

test("commands log to the agent run named in the environment, keeping only the handoff fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-handoff-"));
  writeFileSync(join(dir, "commands.jsonl"), "");
  logCommand(result("plan check", "PASS", [], { commit: "abc", plan: "plans/x.md", output: "lots of text" }), { [HANDOFF_ENV]: dir });
  logCommand(result("doctor", "PASS"), {});
  const log = readLog(dir);
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].data, { commit: "abc", plan: "plans/x.md" });
});

test("rn2native agent run takes a workflow skill's status from the commands its worker ran", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-agents-"));
  const config = join(dir, "agents.json");
  // Asked of git, not read from .git/HEAD: in a worktree .git is a file.
  const sha = run("git", ["rev-parse", "HEAD"], { cwd: ROOT, timeoutMinutes: 1 }).stdout.trim();
  const agents = (script: string): AgentsConfig => ({
    schema: "rn2native-agents/1",
    // A stand-in worker: logs what a real one's rn2native calls would, then says it's done.
    harness: { command: ["sh", "-c", `${script}; echo all done`] },
    tools: { write: "read,bash,edit,write" },
    roles: { worker: { model: "openrouter/deepseek/deepseek-v4.1-flash", tools: "write" } },
    skills: { "port-implement": "worker" },
  });
  const line = (e: LoggedCommand) => `echo '${JSON.stringify(e)}' >> "$${HANDOFF_ENV}/commands.jsonl"`;
  process.env.RN2NATIVE_AGENTS_CONFIG = config;
  try {
    writeFileSync(config, JSON.stringify(agents("true")));
    const chat = agentRun(["--skill", "port-implement", "--prompt", "timeline.index skeleton ios"]);
    assert.deepEqual([chat.status, chat.failures[0].id], ["FAIL", "skill-not-completed"], "exit 0 with no rn2native command is not a pass");

    writeFileSync(config, JSON.stringify(agents(line(entry("checkpoint commit", "PASS", { commit: sha, next_checkpoint: "header" })))));
    const done = agentRun(["--skill", "port-implement", "--prompt", "timeline.index skeleton ios"]);
    assert.equal(done.status, "PASS");
    const handoff = done.data.handoff as { commit: string; data: Record<string, unknown> };
    assert.deepEqual([handoff.commit, handoff.data.next_checkpoint], [sha, "header"]);
    assert.ok(existsSync(join(ROOT, done.artifacts!, "handoff.json")));
    assert.ok(existsSync(join(ROOT, done.artifacts!, "command.json")));
  } finally {
    delete process.env.RN2NATIVE_AGENTS_CONFIG;
  }
});
