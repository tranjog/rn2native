// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type Escalation, type PanelDeps, MAX_CHOICES_PER_SCOPE, PROPOSER, VOTERS, WRITER, escalationOf, extractPanel, guidanceFor, otherLane, readChoices, settle, tally, validateProposal } from "./panel.ts";
import { type Result, result } from "./result.ts";

const LOCKED = "ios/Modules/Tests/FeaturesTests/ABTests.swift";
const FLOW = "shared/e2e/checkpoints/a.b/skeleton.yaml";

const option = (id: string, action: "relock" | "plan" | "port", files: string[]) => ({ id, action, title: `option ${id}`, change: `do ${id}`, files, keeps_checks: true, why: "rn.tsx:1" });
const proposal = (recommended = "A") => ({
  schema: "rn2native-panel/1",
  kind: "proposal",
  summary: "the test pins the wrong copy",
  options: [option("A", "relock", [LOCKED]), option("B", "port", [])],
  recommended,
  owner_only: false,
});

test("the panel takes the majority's option, else the proposer's recommendation", () => {
  assert.deepEqual(tally("A", ["A", "B"]).chosen, "A");
  assert.deepEqual(tally("A", ["B", "B"]), { chosen: "B", rule: "majority", counts: { A: 1, B: 2 } });
  assert.deepEqual(tally("A", ["B", "C"]).rule, "recommended");
  assert.deepEqual(tally("A", ["B", "C"]).chosen, "A");
  // An abstaining voter leaves a panel of three: A alone isn't a majority, so it's the recommendation.
  assert.deepEqual(tally("A", [null, "B"]), { chosen: "A", rule: "recommended", counts: { A: 1, B: 1 } });
});

test("a proposal's options change only what their action allows", () => {
  const locked = new Set([LOCKED, FLOW]);
  assert.deepEqual(validateProposal(proposal(), "a.b", locked).errors, []);
  const bad = {
    ...proposal("Z"),
    options: [option("A", "relock", ["ios/Modules/Sources/Features/AB/ABScreen.swift"]), option("B", "plan", ["plans/other.md"]), option("C", "port", [LOCKED]), { ...option("D", "port", []), action: "approve" }],
  };
  const errors = validateProposal(bad, "a.b", locked).errors.join("\n");
  assert.match(errors, /option A: a relock's files are locked files/);
  assert.match(errors, /option B: a plan option's files are \[plans\/a\.b\.md\]/);
  assert.match(errors, /option C: a port option changes no protected file/);
  assert.match(errors, /option D: action is relock, plan or port/);
  assert.match(errors, /recommended names one of the options/);
  assert.match(validateProposal(null, "a.b", locked).errors[0], /no rn2native-panel\/1 proposal/);
});

test("the panel's JSON is the last of its kind in the output", () => {
  const out = `thinking {not json}\n${JSON.stringify({ schema: "rn2native-panel/1", kind: "vote", vote: "A", why: "x", concerns: "" })}\ndone`;
  assert.equal((extractPanel(out, "vote") as { vote: string }).vote, "A");
  assert.equal(extractPanel(out, "proposal"), null);
});

/** A feature worktree with a lock, an escalated run and fake panel dependencies. */
const fixture = (answers: Record<string, string[]>, opts: { writes?: string[]; relock?: Result } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "port-panel-"));
  mkdirSync(join(root, "plans"), { recursive: true });
  writeFileSync(join(root, "plans/a.b.lock"), JSON.stringify({ schema: "rn2native-lock/1", feature: "a.b", plan: null, tests: { "skeleton/ios": { files: { [LOCKED]: "h", [FLOW]: "h" }, tests: [], flow: FLOW, locked_at: "" } } }));
  const calls: string[] = [];
  const restored: string[] = [];
  const committed: string[][] = [];
  const comments: string[] = [];
  const deps: PanelDeps = {
    agent: (role, prompt) => {
      calls.push(`${role}: ${prompt.split(":")[0]}`);
      const output = answers[role]?.shift() ?? "";
      return result("agent run", "PASS", [], { output, model: `openrouter/x/${role}` });
    },
    relock: (args) => {
      calls.push(`relock ${args.slice(0, 3).join(" ")}`);
      return opts.relock ?? result("tests relock", "PASS", [], { commit: "abc1234def" });
    },
    planCheck: () => result("plan check", "PASS", [], { commit: "plan123" }),
    dirty: () => new Map([["ios/Modules/Sources/Features/AB/ABModel.swift", "porter's work"]]),
    changed: () => opts.writes ?? [LOCKED],
    restore: (path) => void restored.push(path),
    commit: (paths, _subject, trailer) => (committed.push([...paths, trailer]), "choice1"),
    locked: (body) => body(),
    comment: (url) => void comments.push(url),
  };
  const escalation: Escalation = { run_id: "a.b-skeleton-ios-1", checkpoint: "skeleton", platform: "ios", reason: "protected-change", note: "the test pins RN's old copy", url: "https://example.invalid/pr/9" };
  return { root, deps, escalation, calls, restored, committed, comments };
};

const vote = (v: string) => JSON.stringify({ schema: "rn2native-panel/1", kind: "vote", vote: v, why: "rn.tsx:2", concerns: "" });

test("a panel call its provider rate-limited waits and asks again, not as an attempt", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] });
  let limits = 2;
  const waits: number[] = [];
  const agent = f.deps.agent;
  f.deps.agent = (role, prompt) =>
    role === PROPOSER && limits-- > 0 ? result("agent run", "INFRA", [{ id: "agent-failed", message: "pi exited 1: 429: meta/muse-ember is temporarily rate-limited upstream" }]) : agent(role, prompt);
  f.deps.waitRateLimit = (retry) => void waits.push(retry);
  const out = settle(f.root, "a.b", f.escalation, f.deps);
  assert.equal(out.settled, true);
  assert.deepEqual(waits, [1, 2]);
  // Limited every time: after RATE_LIMIT_RETRIES waits it isn't settled, and the 429 is the reason.
  const g = fixture({});
  g.deps.agent = () => result("agent run", "INFRA", [{ id: "agent-failed", message: "pi exited 1: 429" }]);
  let waited = 0;
  g.deps.waitRateLimit = () => void waited++;
  const failed = settle(g.root, "a.b", g.escalation, g.deps);
  assert.equal(failed.settled, false);
  assert.equal(waited, 3);
  assert.match(failed.settled ? "" : failed.failures[0].message, /panel panel-proposer: .*429/);
});

test("a settled relock: proposal, two votes, the writer's change relocked, the choice committed", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("B")] }, { writes: [LOCKED, "ios/Modules/Sources/Features/AB/ABModel.swift"] });
  const out = settle(f.root, "a.b", f.escalation, f.deps);
  assert.equal(out.settled, true);
  assert.deepEqual(f.calls, [`${PROPOSER}: propose`, `${VOTERS[0]}: vote`, `${VOTERS[1]}: vote`, `${WRITER}: apply`, "relock a.b skeleton ios"]);
  // The writer touched the porter's file too: it goes back as it was.
  assert.deepEqual(f.restored, ["ios/Modules/Sources/Features/AB/ABModel.swift"]);
  const [choice] = readChoices(f.root, "a.b");
  assert.deepEqual([choice.id, choice.chosen, choice.rule, choice.commits], ["skeleton-ios-1", "A", "majority", ["abc1234def"]]);
  assert.deepEqual(f.committed, [["plans/a.b.choices", "Port-Choice: a.b/skeleton/ios skeleton-ios-1"]]);
  assert.deepEqual(f.comments, ["https://example.invalid/pr/9"]);
  assert.match(guidanceFor([choice], "skeleton", "ios"), /skeleton-ios-1 \(protected-change: the test pins RN's old copy\): relock — option A/);
  assert.equal(guidanceFor([choice], "skeleton", "android"), "");
});

test("a tests step's escalation: the packet says so, and a port choice guides the tests agent's next run", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(proposal("B"))], [VOTERS[0]]: [vote("B")], [VOTERS[1]]: [vote("B")] });
  const out = settle(f.root, "a.b", { ...f.escalation, reason: "bug-parity", note: "RN never opens the guide that way", step: "tests" }, f.deps);
  assert.equal(out.settled, true);
  const panels = readdirSync(join(f.root, "evidence/.rn2native/panel"));
  const packet = JSON.parse(readFileSync(join(f.root, "evidence/.rn2native/panel", panels[0], "packet.json"), "utf8"));
  assert.equal(packet.step, "tests");
  assert.ok(!f.calls.some((c) => c.startsWith(WRITER) || c.startsWith("relock")));
  const [choice] = readChoices(f.root, "a.b");
  assert.match(guidanceFor([choice], "skeleton", "ios"), /skeleton-ios-1 \(bug-parity: RN never opens the guide that way\): port — option B/);
  // A port step's packet says port; an unlocked file in a relock points at guidance instead.
  const g = fixture({ [PROPOSER]: [JSON.stringify(proposal("B"))], [VOTERS[0]]: [vote("B")], [VOTERS[1]]: [vote("B")] });
  settle(g.root, "a.b", g.escalation, g.deps);
  const gp = readdirSync(join(g.root, "evidence/.rn2native/panel"));
  assert.equal(JSON.parse(readFileSync(join(g.root, "evidence/.rn2native/panel", gp[0], "packet.json"), "utf8")).step, "port");
  const unlocked = { ...proposal("A"), options: [option("A", "relock", ["shared/e2e/checkpoints/a.b/new.yaml"])] };
  assert.match(validateProposal(unlocked, "a.b", new Set([LOCKED])).errors.join("\n"), /still writing .* takes a port option/);
});

test("a port choice changes nothing protected; it is guidance for the next port run", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(proposal("B"))], [VOTERS[0]]: [vote("B")], [VOTERS[1]]: ["no json"] });
  const out = settle(f.root, "a.b", f.escalation, f.deps);
  assert.equal(out.settled, true);
  assert.ok(!f.calls.some((c) => c.startsWith(WRITER) || c.startsWith("relock")));
  const [choice] = readChoices(f.root, "a.b");
  assert.equal(choice.votes[1].vote, null, "a voter that never answered abstains");
});

test("the panel doesn't settle what needs the owner, an invalid proposal, or a failed relock", () => {
  const owner = fixture({ [PROPOSER]: [JSON.stringify({ ...proposal(), owner_only: true })] });
  assert.deepEqual(settle(owner.root, "a.b", owner.escalation, owner.deps), { settled: false, failures: [{ id: "panel-owner-only", message: "the panel's proposer found no option without the owner's own action: the test pins the wrong copy" }] });
  const invalid = fixture({ [PROPOSER]: ["nope", "still nope"] });
  const out = settle(invalid.root, "a.b", invalid.escalation, invalid.deps);
  assert.equal(out.settled ? "" : out.failures[0].id, "panel-invalid");
  assert.equal(invalid.calls.length, 2, "asked once more with the errors");
  const failed = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] }, { relock: result("tests relock", "FAIL", [{ id: "lint", message: "swift-format" }]) });
  const relock = settle(failed.root, "a.b", failed.escalation, failed.deps);
  assert.equal(relock.settled ? "" : relock.failures[0].message, "panel relock of skeleton/ios: swift-format");
  assert.deepEqual(readChoices(failed.root, "a.b"), [], "nothing recorded for a choice that wasn't applied");
  const untouched = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] }, { writes: [] });
  assert.equal((settle(untouched.root, "a.b", untouched.escalation, untouched.deps) as { failures: Array<{ id: string }> }).failures[0].id, "panel-unapplied");
});

// rn2native run --parallel: both lanes escalate the same gap in the plan they share. The other lane's
// panel committed the plan fix first, so this panel's writer finds nothing to change.
const PLAN = "plans/a.b.md";
const planProposal = { ...proposal(), options: [option("A", "plan", [PLAN]), option("B", "port", [])] };
const siblingChoice = (platform: string, action: "plan" | "port", commits: string[]) => ({
  id: `skeleton-${platform}-1`,
  checkpoint: "skeleton",
  platform,
  escalation: {},
  options: [option("A", action, action === "plan" ? [PLAN] : [])],
  chosen: "A",
  votes: [],
  commits,
});
const withChoices = (root: string, choices: object[]) => writeFileSync(join(root, "plans/a.b.choices"), JSON.stringify({ schema: "rn2native-choices/1", feature: "a.b", choices }));

test("a plan choice the other lane's panel already committed counts as applied", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(planProposal)], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] }, { writes: [] });
  let planChecks = 0;
  f.deps.planCheck = () => (planChecks++, result("plan check", "PASS", [], { commit: "plan123" }));
  withChoices(f.root, [siblingChoice("android", "plan", ["sibling1"])]);
  const out = settle(f.root, "a.b", f.escalation, f.deps);
  assert.equal(out.settled, true);
  assert.equal(planChecks, 0, "nothing new to check: the sibling's plan check passed and committed");
  const choices = readChoices(f.root, "a.b");
  assert.deepEqual(choices.map((c) => c.id), ["skeleton-android-1", "skeleton-ios-1"]);
  assert.deepEqual(choices[1].commits, ["sibling1"]);
});

test("without the other lane's committed plan choice, an unchanged plan is still unapplied", () => {
  const settleWith = (choices: object[]) => {
    const f = fixture({ [PROPOSER]: [JSON.stringify(planProposal)], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] }, { writes: [] });
    withChoices(f.root, choices);
    const out = settle(f.root, "a.b", f.escalation, f.deps);
    return out.settled ? "settled" : out.failures[0].id;
  };
  assert.equal(settleWith([]), "panel-unapplied");
  assert.equal(settleWith([siblingChoice("android", "port", [])]), "panel-unapplied", "a port choice changed no plan");
  assert.equal(settleWith([siblingChoice("android", "plan", [])]), "panel-unapplied", "nothing committed");
  assert.equal(settleWith([{ ...siblingChoice("android", "plan", ["x"]), checkpoint: "tab-switch" }]), "panel-unapplied", "another checkpoint");
});

test("a choice the other lane records while the panel runs is kept", () => {
  const f = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] });
  const agent = f.deps.agent;
  f.deps.agent = (role, prompt) => {
    if (role === WRITER) withChoices(f.root, [siblingChoice("android", "plan", ["sibling1"])]);
    return agent(role, prompt);
  };
  assert.equal(settle(f.root, "a.b", f.escalation, f.deps).settled, true);
  assert.deepEqual(readChoices(f.root, "a.b").map((c) => c.id), ["skeleton-android-1", "skeleton-ios-1"]);
});

test("after MAX_CHOICES_PER_SCOPE choices on a checkpoint, its next escalation is the owner's", () => {
  const f = fixture({});
  const earlier = Array.from({ length: MAX_CHOICES_PER_SCOPE }, (_, i) => ({ id: `skeleton-ios-${i + 1}`, checkpoint: "skeleton", platform: "ios", escalation: {}, options: [], votes: [] }));
  writeFileSync(join(f.root, "plans/a.b.choices"), JSON.stringify({ schema: "rn2native-choices/1", feature: "a.b", choices: earlier }));
  const out = settle(f.root, "a.b", f.escalation, f.deps);
  assert.equal(out.settled ? "" : out.failures[0].id, "panel-exhausted");
  assert.deepEqual(f.calls, []);
});

test("the escalation comes from the agent step's handoff and its run's escalation.json", () => {
  const root = mkdtempSync(join(tmpdir(), "port-panel-"));
  mkdirSync(join(root, "evidence/runs/r1"), { recursive: true });
  writeFileSync(join(root, "evidence/runs/r1/escalation.json"), JSON.stringify({ checkpoint: "skeleton", platform: "android", reason: "architecture", note: "needs Shell.kt" }));
  const out = result("agent run", "BLOCKED", [{ id: "escalated", message: "the skill escalated (architecture): https://github.com/o/r/pull/7" }], { handoff: { run_id: "r1" } });
  assert.deepEqual(escalationOf(root, out), { run_id: "r1", checkpoint: "skeleton", platform: "android", reason: "architecture", note: "needs Shell.kt", url: "https://github.com/o/r/pull/7" });
  assert.equal(escalationOf(root, result("agent run", "BLOCKED", [{ id: "tests-locked", message: "x" }])), null);
  assert.equal(readFileSync(join(root, "evidence/runs/r1/escalation.json"), "utf8").includes("architecture"), true);
});

test("in a lane, the writer's stray files go back, but never the other lane's work in progress", () => {
  const android = "android/feature/a-b/src/main/kotlin/AB.kt";
  const ios = "ios/Modules/Sources/Features/AB/ABModel.swift";
  // Outside lanes, any file outside the option's goes back (as before).
  assert.equal(otherLane(android, "ios", undefined), false);
  // In the iOS lane, the Android lane's files and shared/ are left alone; its own and plans/ aren't.
  assert.equal(otherLane(android, "ios", "ios"), true);
  assert.equal(otherLane("shared/e2e/checkpoints/a.b/skeleton.yaml", "ios", "ios"), true);
  assert.equal(otherLane(ios, "ios", "ios"), false);
  assert.equal(otherLane("plans/a.b.md", "ios", "ios"), false);

  const prior = process.env.RN2NATIVE_LANE;
  process.env.RN2NATIVE_LANE = "ios";
  try {
    const f = fixture({ [PROPOSER]: [JSON.stringify(proposal())], [VOTERS[0]]: [vote("A")], [VOTERS[1]]: [vote("A")] }, { writes: [LOCKED, ios, android] });
    assert.equal(settle(f.root, "a.b", f.escalation, f.deps).settled, true);
    assert.deepEqual(f.restored, [ios]);
  } finally {
    if (prior === undefined) delete process.env.RN2NATIVE_LANE;
    else process.env.RN2NATIVE_LANE = prior;
  }
});
