// node --test "src/cli/start.test.ts"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tool } from "../home.ts";
import { checkAnswer, parseStartArgs, setConfig, startIn } from "./start.ts";

/** One agent installed, none launching: the agents step picks it without asking. */
const oneAgent = { installed: () => ["codex"], launcher: () => null };

const folder = () => mkdtempSync(join(tmpdir(), "start-"));
const ok = (data: unknown = {}) => ({ status: 0, stdout: JSON.stringify({ schema: "rn2native-result/1", command: "x", status: "PASS", failures: [], data }), stderr: "" });
const blockedInit = (failures: object[]) => ({ status: 4, stdout: JSON.stringify({ schema: "rn2native-result/1", command: "init", status: "BLOCKED", failures, data: {} }), stderr: "" });

/**
 * A fake setup: real git, and each rn2native step writing what the real one would, so start's
 * state checks see it. `init` asks its questions until their config keys are set.
 */
const fakeRunner = (root: () => string, options: { initAsks?: Array<{ id: string; key: string }>; newFails?: boolean } = {}) => {
  const calls: string[] = [];
  const runner = (command: string, args: string[], cwd: string) => {
    if (command === "git") {
      const out = spawnSync("git", args, { cwd, encoding: "utf8" });
      return { status: out.status, stdout: out.stdout, stderr: out.stderr };
    }
    const r = root();
    const name = command === tool("rn2native") ? args.slice(0, 2).join(" ") : command.split("/").pop()!;
    calls.push(name);
    if (name.startsWith("init")) {
      mkdirSync(join(r, ".rn2native"), { recursive: true });
      const config = existsSync(join(r, ".rn2native/config.json")) ? JSON.parse(readFileSync(join(r, ".rn2native/config.json"), "utf8")) : {};
      const open = (options.initAsks ?? []).filter((q) => q.key.split(".").reduce<any>((v, p) => v?.[p], config) === undefined);
      writeFileSync(join(r, ".rn2native/analysis.json"), "{}");
      writeFileSync(join(r, ".rn2native/config.json"), JSON.stringify({ ...config, rn_checkout: "../rn" }));
      spawnSync("git", ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},reference/rn`], { cwd: r });
      if (open.length) return blockedInit(open.map((q) => ({ id: q.id, message: `which ${q.id}? (set ${q.key})`, key: q.key })));
      return ok({ kind: "expo" });
    }
    if (name === "sync-reference") mkdirSync(join(r, "shared/test-ids"), { recursive: true }), writeFileSync(join(r, "shared/test-ids/test-ids.json"), "{}");
    if (name === "ci setup") setConfig(r, "ci", args[3]);
    if (name === "new") {
      mkdirSync(join(r, "ios"), { recursive: true });
      if (options.newFails) return { status: 1, stdout: JSON.stringify({ schema: "rn2native-result/1", command: "new", status: "FAIL", failures: [{ id: "gen-failed", message: "Error: tokens: font X has no asset x" }], data: {} }), stderr: "" };
    }
    if (name === "manifest") {
      mkdirSync(join(r, "docs"), { recursive: true });
      writeFileSync(join(r, "docs/parity-manifest.yaml"), "schema: rn2native-manifest/1\nreference: x\nfeatures:\n  - feature: home.index\n    rn_sources: []\n    risk: low\n    states: []\n    bug_parity: []\n    status: { ios: pending, android: pending }\nflows: []\nretired: []\n");
    }
    return ok();
  };
  return { runner, calls };
};

/** A folder with a checked-out reference/rn, as `git submodule update --init` leaves it. */
const checkoutReference = (root: string) => mkdirSync(join(root, "reference/rn/.git"), { recursive: true });

test("an agent gets each question, and the command that answers it", () => {
  const dir = folder();
  const first = startIn(dir, {}, null, fakeRunner(() => dir).runner, undefined, oneAgent);
  assert.equal(first.status, "BLOCKED");
  assert.deepEqual((first.data as any).questions.map((q: any) => q.id), ["git-init"]);
  assert.equal((first.data as any).answer_with, "rn2native start --answer git-init=<yes|no>");
  assert.match((first.data as any).guide, /Never guess an answer/);

  const second = startIn(dir, { "git-init": "yes" }, null, fakeRunner(() => dir).runner, undefined, oneAgent);
  assert.deepEqual((second.data as any).questions.map((q: any) => q.id), ["rn"], "then the RN app's path");
});

test("init's questions are config keys: the answers go into the config, and init runs again", () => {
  const dir = folder();
  mkdirSync(join(dir, "rn"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const { runner } = fakeRunner(() => dir, { initAsks: [{ id: "bundle-id", key: "app.ios.bundle_id" }] });
  const asked = startIn(dir, { rn: "rn" }, null, runner, undefined, oneAgent);
  assert.deepEqual((asked.data as any).questions.map((q: any) => [q.id, q.key]), [["bundle-id", "app.ios.bundle_id"]]);

  checkoutReference(dir);
  const done = startIn(dir, { "bundle-id": "com.example.app", ci: "local" }, null, runner, undefined, oneAgent);
  assert.equal(JSON.parse(readFileSync(join(dir, ".rn2native/config.json"), "utf8")).app.ios.bundle_id, "com.example.app");
  assert.equal(done.status, "PASS", JSON.stringify(done.failures));
  assert.equal((done.data as any).next, "rn2native run home.index");
});

test("at a terminal, the questions are asked there and setup carries on", () => {
  const dir = folder();
  mkdirSync(join(dir, "rn"));
  const asked: string[] = [];
  const { runner, calls } = fakeRunner(() => dir);
  const answers: Record<string, string> = { "git-init": "yes", rn: "rn", ci: "github" };
  // reference/rn is checked out once init has pinned it.
  const result = startIn(dir, {}, (q) => (asked.push(q.id), q.id === "ci" && checkoutReference(dir), answers[q.id]), (c, a, w) => {
    const out = runner(c, a, w);
    if (c === tool("rn2native") && a[0] === "init") checkoutReference(dir);
    return out;
  }, undefined, oneAgent);
  assert.equal(result.status, "PASS", JSON.stringify(result.failures));
  assert.deepEqual(asked, ["git-init", "rn", "ci"]);
  assert.deepEqual(calls, ["init --rn", "sync-reference", "ci setup", "new", "manifest"]);
});

test("a bad answer is refused with what would do", () => {
  const dir = folder();
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const res = startIn(dir, { rn: "no/such/app" }, null, fakeRunner(() => dir).runner, undefined, oneAgent);
  assert.equal(res.status, "INVALID");
  assert.match(res.failures[0].message, /^rn: no\/such\/app doesn't exist/);
  assert.equal(checkAnswer({ id: "ci", prompt: "", kind: "choice", options: [{ value: "local", label: "" }] }, "nightly", dir), "one of local");
});

test("a new that failed part-way isn't taken as done because ios/ exists", () => {
  const dir = folder();
  mkdirSync(join(dir, "rn"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const { runner } = fakeRunner(() => dir, { newFails: true });
  const wrap = (c: string, a: string[], w: string) => {
    const out = runner(c, a, w);
    if (c === tool("rn2native") && a[0] === "init") checkoutReference(dir);
    return out;
  };
  const failed = startIn(dir, { rn: "rn", ci: "local" }, null, wrap, undefined, oneAgent);
  assert.equal(failed.status, "FAIL");
  assert.match(failed.failures[0].message, /font X has no asset/);
  const again = startIn(dir, {}, null, wrap, undefined, oneAgent);
  assert.equal(again.status, "FAIL", "new runs again rather than being skipped");
  assert.equal((again.data as any).steps.find((s: any) => s.id === "new").status, "failed");
});

test("arguments: --rn, repeated --answer, --no-input", () => {
  assert.deepEqual(parseStartArgs(["--rn", "../app", "--answer", "ci=both", "--answer", "launch={\"a\":1}", "--no-input"]), { answers: { rn: "../app", ci: "both", launch: '{"a":1}' }, input: false });
  assert.throws(() => parseStartArgs(["--answer", "nokey"]));
});

test("a config answer that's JSON is stored as JSON", () => {
  const dir = folder();
  setConfig(dir, "launch", '{"signed-in":{"screen":"Home"}}');
  setConfig(dir, "app.name", "Shop");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".rn2native/config.json"), "utf8")), { launch: { "signed-in": { screen: "Home" } }, app: { name: "Shop" } });
});

test("the agents: the installed CLIs, the launching one by default, a second for reviews", () => {
  const dir = folder();
  mkdirSync(join(dir, "rn"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const { runner } = fakeRunner(() => dir);
  const wrap = (c: string, a: string[], w: string) => {
    const out = runner(c, a, w);
    if (c === tool("rn2native") && a[0] === "init") checkoutReference(dir);
    return out;
  };
  const several = { installed: () => ["claude", "codex", "pi"], launcher: () => "codex" };
  const asked = startIn(dir, { rn: "rn", ci: "local" }, null, wrap, undefined, several);
  const question = (asked.data as any).questions[0];
  assert.equal(question.id, "agent");
  assert.deepEqual(question.options.map((o: any) => o.value), ["claude", "codex", "pi"]);
  assert.equal(question.default, "codex", "the agent start was launched from");

  const done = startIn(dir, { agent: "codex", "review-agent": "pi", "pi-model": "openrouter/vendor/model" }, null, wrap, undefined, several);
  assert.equal(done.status, "PASS", JSON.stringify(done.failures));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".rn2native/agents.json"), "utf8")), {
    schema: "rn2native-agents/2",
    default_adapter: "codex",
    roles: { reviewer: { adapter: "pi" }, "reviewer-high-risk": { adapter: "pi" }, "panel-voter-a": { adapter: "pi" } },
    tiers: { pi: { strong: "openrouter/vendor/model", balanced: "openrouter/vendor/model", fast: "openrouter/vendor/model" } },
  });
});

test("no agent CLI installed: setup stops and says how to get one", () => {
  const dir = folder();
  mkdirSync(join(dir, "rn"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const { runner } = fakeRunner(() => dir);
  const wrap = (c: string, a: string[], w: string) => {
    const out = runner(c, a, w);
    if (c === tool("rn2native") && a[0] === "init") checkoutReference(dir);
    return out;
  };
  const res = startIn(dir, { rn: "rn", ci: "local" }, null, wrap, undefined, { installed: () => [], launcher: () => null });
  assert.equal(res.status, "BLOCKED");
  assert.match(res.failures[0].message, /no agent CLI found/);
});
