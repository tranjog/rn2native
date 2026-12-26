// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type Result, Stop } from "./result.ts";
import { type RunOptions, aheadFeature, checkRepairs, lacksScreens, nextFor, readThroughDrops, laneHold, runLoop, unusedPlatforms } from "./run.ts";
import type { Facts, Next } from "./status.ts";

const base = (): Facts => ({
  feature: "a.b",
  accepted: false,
  planned: null,
  scaffolded: null,
  checkpoints: [{ name: "skeleton", platforms: ["ios", "android"], repair: false }],
  tested: {},
  flows: { "skeleton/ios": false, "skeleton/android": false },
  captured: {},
  committed: {},
  lastRun: null,
  pr: null,
});

const ok = (status: Result["status"] = "PASS", failures: Result["failures"] = []): Result =>
  ({ schema: "rn2native-result/1", command: "agent run", status, failures, failures_total: failures.length, artifacts: null, data: {} }) as Result;

/** A fake branch: each agent step writes its fact, as the real skills' rn2native commands do. */
const branch = (facts: Facts, misbehave: (next: Next) => Result | null = () => null) => {
  const calls: string[] = [];
  const agent = (next: Next) => {
    calls.push([next.step, next.checkpoint, next.platform].filter(Boolean).join(" "));
    const odd = misbehave(next);
    if (odd) return odd;
    const key = `${next.checkpoint}/${next.platform}`;
    if (next.step === "plan") facts.planned = "p";
    if (next.step === "scaffold") facts.scaffolded = "s";
    if (next.step === "tests") facts.tested[key] = "t";
    if (next.step === "port") {
      facts.committed[key] = "c";
      facts.lastRun = `a.b-skeleton-${next.platform}-20261120T000000Z`;
    }
    return ok();
  };
  const prOpen = (runId: string) => {
    calls.push(`pr ${runId}`);
    facts.pr = "https://example.invalid/pr/1";
    return ok();
  };
  const capture = (args: string[], platform: string) => {
    calls.push(`capture ${args.join(" ")} ${platform}`);
    facts.captured[`${args[1]}/${platform}`] = true;
    return ok();
  };
  return { calls, deps: { facts: () => facts, agent, prOpen, capture } };
};

const both: RunOptions = { platforms: ["ios", "android"], until: null, maxSteps: 40, dryRun: false };

test("rn2native run goes from nothing to an open PR, iOS before Android in each checkpoint", () => {
  const { calls, deps } = branch(base());
  const out = runLoop("a.b", both, deps);
  assert.equal(out.status, "PASS");
  assert.deepEqual(calls, ["plan", "scaffold", "tests skeleton ios", "port skeleton ios", "tests skeleton android", "port skeleton android", "pr a.b-skeleton-android-20261120T000000Z"]);
});

test("with a reference device it captures the checkpoint's RN reference itself", () => {
  const facts = { ...base(), flows: { "skeleton/ios": true, "skeleton/android": false }, referenceDevices: { ios: "SIM" } };
  const { calls, deps } = branch(facts);
  assert.equal(runLoop("a.b", both, deps).status, "PASS");
  assert.deepEqual(calls.slice(2, 5), ["tests skeleton ios", "capture a.b skeleton ios", "port skeleton ios"]);
});

test("a gate's missing manifest-flow capture is made, then the step runs again", () => {
  let missing = true;
  const { calls, deps } = branch(base(), (next) => {
    if (next.step !== "port" || next.platform !== "android" || !missing) return null;
    missing = false;
    return ok("BLOCKED", [{ id: "reference-uncaptured", message: "no RN capture of help-button on android at /x: capture it with rn2native reference capture help-button --device <d> (rn2native run does it)" }]);
  });
  assert.equal(runLoop("a.b", both, deps).status, "PASS");
  assert.deepEqual(calls.slice(5, 8), ["port skeleton android", "capture help-button android", "port skeleton android"]);
});

test("without a reference device it stops for the owner, and continues from the branch afterwards", () => {
  const facts = { ...base(), flows: { "skeleton/ios": true, "skeleton/android": false } };
  const { calls, deps } = branch(facts);
  const paused = runLoop("a.b", both, deps);
  assert.deepEqual([paused.status, paused.failures[0].id], ["BLOCKED", "awaiting-owner"]);
  assert.match(paused.failures[0].message, /rn2native reference capture a\.b skeleton/);
  facts.captured["skeleton/ios"] = true;
  assert.equal(runLoop("a.b", both, deps).status, "PASS");
  assert.equal(calls.filter((c) => c === "tests skeleton ios").length, 1, "nothing done twice");
});

test("a step whose fact never appears is no progress; an agent's owner pause is the owner's", () => {
  const stuck = branch(base(), (next) => (next.step === "scaffold" ? ok("FAIL") : null));
  const out = runLoop("a.b", both, stuck.deps);
  assert.deepEqual([out.status, out.failures[0].id], ["BLOCKED", "no-progress"]);
  assert.equal(stuck.calls.filter((c) => c === "scaffold").length, 2);
  const review = branch(base(), (next) => (next.step === "plan" ? ok("BLOCKED", [{ id: "plan-review", message: "line 4 is still wrong" }]) : null));
  const paused = runLoop("a.b", both, review.deps);
  assert.deepEqual([paused.status, paused.failures.map((f) => f.id)], ["BLOCKED", ["awaiting-owner", "plan-review"]]);
  const decisions = branch({ ...base(), pendingDecisions: [{ id: "a.b-bug-1", proposed: "fix", behavior: "Day 1", ref: "r" }] });
  const done = runLoop("a.b", both, decisions.deps);
  assert.deepEqual([done.status, (done.data.pending_decisions as Array<{ id: string }>).map((d) => d.id)], ["PASS", ["a.b-bug-1"]], "pending decisions never stop the run");
});

test("--until, --platform and --dry-run", () => {
  const until = branch(base());
  assert.equal(runLoop("a.b", { ...both, until: "tests" }, until.deps).status, "PASS");
  assert.deepEqual(until.calls, ["plan", "scaffold", "tests skeleton ios"]);
  const ios = branch(base());
  runLoop("a.b", { ...both, platforms: ["ios"] }, ios.deps);
  assert.deepEqual(ios.calls, ["plan", "scaffold", "tests skeleton ios", "port skeleton ios"]);
  assert.equal(nextFor({ ...base(), planned: "p", scaffolded: "s", tested: { "skeleton/ios": "t" }, committed: { "skeleton/ios": "c" } }, ["ios"]).who, "none");
  const dry = branch(base());
  assert.match(String(runLoop("a.b", { ...both, dryRun: true }, dry.deps).data.reason), /next: plan/);
  assert.deepEqual(dry.calls, []);
});

test("the RN build is installed unless rn2native installed the same or a newer one", async () => {
  const { needsRnInstall } = await import("./rnref.ts");
  assert.equal(needsRnInstall(null, "2026-11-20T00:00:00Z"), true);
  assert.equal(needsRnInstall({ app: "native", installed_at: "2026-11-21T00:00:00Z" }, "2026-11-20T00:00:00Z"), true);
  assert.equal(needsRnInstall({ app: "rn", installed_at: "2026-11-19T00:00:00Z" }, "2026-11-20T00:00:00Z"), true);
  assert.equal(needsRnInstall({ app: "rn", installed_at: "2026-11-21T00:00:00Z" }, "2026-11-20T00:00:00Z"), false);
});

test("a step its device failed gets the device restarted once, then runs again", () => {
  const facts = { ...base(), flows: { "skeleton/ios": false, "skeleton/android": true }, referenceDevices: { android: "EMU" } };
  let hangs = 1;
  const { calls, deps } = branch(facts);
  const capture = deps.capture;
  const restarts: string[] = [];
  const flaky = {
    ...deps,
    capture: (args: string[], platform: string) => {
      if (hangs-- > 0) {
        calls.push(`capture ${args.join(" ")} ${platform}`);
        return ok("INFRA", [{ id: "driver-failed", message: "segment 01-Login failed (Pixel Launcher isn't responding)" }]);
      }
      return capture(args, platform as "ios" | "android");
    },
    recover: (next: Next) => (restarts.push(`${next.step} ${next.platform}`), "EMU"),
  };
  const out = runLoop("a.b", both, flaky);
  assert.equal(out.status, "PASS");
  assert.deepEqual(restarts, ["reference android"]);
  assert.equal(calls.filter((c) => c === "capture a.b skeleton android").length, 2, "the capture ran again after the restart");
  assert.equal((out.data.ran as Array<{ recovered?: string }>).filter((r) => r.recovered).length, 1);

  // A second device failure on the same step, or a device that can't be restarted, stops the run.
  const stubborn = branch({ ...base(), flows: { "skeleton/ios": false, "skeleton/android": true }, referenceDevices: { android: "EMU" } });
  const stopped = runLoop("a.b", both, {
    ...stubborn.deps,
    capture: () => ok("INFRA", [{ id: "driver-failed", message: "hung" }]),
    recover: () => "EMU",
  });
  assert.deepEqual([stopped.status, stopped.failures[0].id], ["INFRA", "driver-failed"]);
  const ios = branch(base(), (next) => (next.step === "port" && next.platform === "ios" ? ok("BLOCKED", [{ id: "escalated", message: "the skill escalated (infra): url" }]) : null));
  const noRestart = runLoop("a.b", both, { ...ios.deps, recover: () => null });
  assert.deepEqual([noRestart.status, noRestart.failures[0].id], ["BLOCKED", "escalated"]);
});

test("a failed Android RN capture gets the emulator restarted once before it runs again", () => {
  const facts = { ...base(), flows: { "skeleton/ios": false, "skeleton/android": true }, referenceDevices: { android: "EMU" } };
  let fails = 1;
  const { calls, deps } = branch(facts);
  const capture = deps.capture;
  const restarts: string[] = [];
  const out = runLoop("a.b", both, {
    ...deps,
    capture: (args: string[], platform: string) => {
      if (fails-- > 0) {
        calls.push(`capture ${args.join(" ")} ${platform}`);
        return ok("FAIL", [{ id: "flow-failed", message: "segment 01-TimelineIndex failed" }]);
      }
      return capture(args, platform as "ios" | "android");
    },
    recover: (next: Next) => (restarts.push(`${next.step} ${next.platform}`), "EMU"),
  });
  assert.equal(out.status, "PASS");
  assert.deepEqual(restarts, ["reference android"]);
  assert.equal(calls.filter((c) => c === "capture a.b skeleton android").length, 2);
});

test("an agent step its model's provider rate-limited waits and runs again, up to RATE_LIMIT_RETRIES times", () => {
  const limited = ok("INFRA", [{ id: "agent-failed", message: 'pi exited 1: 429: {"message":"Provider returned error","code":429}' }]);
  let left = 2;
  const { calls, deps } = branch(base(), (next) => (next.step === "tests" && left-- > 0 ? limited : null));
  const waits: number[] = [];
  const out = runLoop("a.b", both, { ...deps, waitRateLimit: (retry) => void waits.push(retry) });
  assert.equal(out.status, "PASS");
  assert.deepEqual(waits, [1, 2], "a longer wait each time");
  assert.equal(calls.filter((c) => c === "tests skeleton ios").length, 3);
  assert.equal((out.data.ran as Array<{ retried?: string }>).filter((r) => r.retried === "rate-limit").length, 2);
  // Still limited after RATE_LIMIT_RETRIES waits: the failure stands.
  const always = branch(base(), (next) => (next.step === "tests" ? limited : null));
  const stopped = runLoop("a.b", both, { ...always.deps, waitRateLimit: () => {} });
  assert.equal(stopped.status, "INFRA");
  assert.equal(always.calls.filter((c) => c === "tests skeleton ios").length, 4, "the first run and RATE_LIMIT_RETRIES more");
});

test("an agent step that lost the network waits for it and runs again, up to NETWORK_RETRIES times", () => {
  let drops = 2;
  const { calls, deps } = branch(base(), (next) =>
    next.step === "tests" && drops-- > 0 ? ok("INFRA", [{ id: "agent-failed", message: "pi exited 1: Connection error.: getaddrinfo ENOTFOUND openrouter.ai" }]) : null,
  );
  let waits = 0;
  const out = runLoop("a.b", both, { ...deps, waitForNetwork: () => (waits++, true) });
  assert.equal(out.status, "PASS");
  assert.equal(waits, 2);
  assert.equal(calls.filter((c) => c === "tests skeleton ios").length, 3, "two drops, then the step went through");
  assert.equal((out.data.ran as Array<{ retried?: string }>).filter((r) => r.retried === "network").length, 2);

  // A network that never comes back, or more drops than NETWORK_RETRIES, stops the run as before.
  const down = branch(base(), (next) => (next.step === "tests" ? ok("INFRA", [{ id: "agent-failed", message: "ETIMEDOUT" }]) : null));
  const stopped = runLoop("a.b", both, { ...down.deps, waitForNetwork: () => false });
  assert.deepEqual([stopped.status, stopped.failures[0].id], ["INFRA", "agent-failed"]);
  const flapping = branch(base(), (next) => (next.step === "tests" ? ok("INFRA", [{ id: "agent-failed", message: "ECONNRESET" }]) : null));
  const gaveUp = runLoop("a.b", both, { ...flapping.deps, waitForNetwork: () => true });
  assert.equal(gaveUp.status, "INFRA");
  assert.equal(flapping.calls.filter((c) => c === "tests skeleton ios").length, 4, "the first run and NETWORK_RETRIES more");
  // Any other INFRA isn't the network's.
  const other = branch(base(), (next) => (next.step === "tests" ? ok("INFRA", [{ id: "harness-missing", message: "pi not found" }]) : null));
  let asked = false;
  const harness = runLoop("a.b", both, { ...other.deps, waitForNetwork: () => (asked = true) });
  assert.deepEqual([harness.status, asked], ["INFRA", false]);
});

test("a port worker that stopped after its full gate passed gets the checkpoint committed, not rerun", () => {
  let stalls = 1;
  const { calls, deps } = branch(base(), (next) =>
    next.step === "port" && next.platform === "ios" && stalls-- > 0 ? ok("INFRA", [{ id: "agent-timeout", message: "no result after 90 minutes" }]) : null,
  );
  const facts = deps.facts();
  const asked: string[] = [];
  const commitPassed = (next: Next) => {
    asked.push(`${next.checkpoint} ${next.platform}`);
    facts.committed[`${next.checkpoint}/${next.platform}`] = "c";
    return ok();
  };
  const out = runLoop("a.b", both, { ...deps, commitPassed });
  assert.equal(out.status, "PASS");
  assert.deepEqual(asked, ["skeleton ios"]);
  assert.equal(calls.filter((c) => c === "port skeleton ios").length, 1, "no second worker");
  const ran = out.data.ran as Array<{ step: string; platform?: string; committed?: string; retried?: string }>;
  assert.deepEqual(ran.filter((r) => r.committed === "passed-gate").map((r) => r.platform), ["ios"]);
  assert.equal(ran.filter((r) => r.retried).length, 0);

  // Its last passing gate is stale (it edited after): the worker runs again, as before.
  let again = 1;
  const stale = branch(base(), (next) =>
    next.step === "port" && next.platform === "ios" && again-- > 0 ? ok("INFRA", [{ id: "agent-stalled", message: "nothing changed for 45 minutes" }]) : null,
  );
  const rerun = runLoop("a.b", both, { ...stale.deps, commitPassed: () => ok("BLOCKED", [{ id: "gate-stale", message: "ios/ changed after the last passing gate" }]) });
  assert.equal(rerun.status, "PASS");
  assert.equal(stale.calls.filter((c) => c === "port skeleton ios").length, 2);
  // Only a port step: a stalled tests step isn't committed this way.
  let tested = 1;
  const tests = branch(base(), (next) => (next.step === "tests" && tested-- > 0 ? ok("INFRA", [{ id: "agent-stalled", message: "x" }]) : null));
  let committedTests = false;
  runLoop("a.b", both, { ...tests.deps, commitPassed: () => ((committedTests = true), ok()) });
  assert.equal(committedTests, false);
});

test("an agent step that stalled or ran out of time runs once more, then stops the run", () => {
  let stalls = 1;
  const { calls, deps } = branch(base(), (next) =>
    next.step === "port" && stalls-- > 0 ? ok("INFRA", [{ id: "agent-stalled", message: "nothing changed for 45 minutes" }]) : null,
  );
  const out = runLoop("a.b", both, deps);
  assert.equal(out.status, "PASS");
  assert.equal(calls.filter((c) => c === "port skeleton ios").length, 2);
  assert.equal((out.data.ran as Array<{ retried?: string }>).filter((r) => r.retried === "stalled").length, 1);

  const stuck = branch(base(), (next) => (next.step === "port" ? ok("INFRA", [{ id: "agent-timeout", message: "no result after 90 minutes" }]) : null));
  const stopped = runLoop("a.b", both, stuck.deps);
  assert.deepEqual([stopped.status, stopped.failures[0].id], ["INFRA", "agent-timeout"]);
  assert.equal(stuck.calls.filter((c) => c === "port skeleton ios").length, 2);
});

test("an escalation the panel settles runs the step again; one it doesn't settle stops the run", () => {
  let escalations = 1;
  const escalated = ok("BLOCKED", [{ id: "escalated", message: "the skill escalated (protected-change)" }]);
  const { calls, deps } = branch(base(), (next) => (next.step === "port" && next.platform === "ios" && escalations-- > 0 ? escalated : null));
  const choice = { id: "skeleton-ios-1", checkpoint: "skeleton", platform: "ios", chosen: "A", rule: "majority", escalation: { reason: "protected-change" }, options: [{ id: "A", action: "relock", title: "fix the test" }] };
  const out = runLoop("a.b", both, { ...deps, settle: () => ({ settled: true, choice }) as never });
  assert.equal(out.status, "PASS");
  assert.equal(calls.filter((c) => c === "port skeleton ios").length, 2, "the step ran again after the choice");
  assert.equal((out.data.ran as Array<{ choice?: string }>).filter((r) => r.choice === "skeleton-ios-1").length, 1);
  assert.deepEqual((out.data.choices as Array<{ id: string; title: string }>).map((c) => [c.id, c.title]), [["skeleton-ios-1", "fix the test"]]);

  // Unsettled: the panel's reason and the escalation stop the run.
  const stuck = branch(base(), (next) => (next.step === "port" ? escalated : null));
  const stopped = runLoop("a.b", both, { ...stuck.deps, settle: () => ({ settled: false, failures: [{ id: "panel-owner-only", message: "needs the owner" }] }) });
  assert.deepEqual([stopped.status, stopped.failures.map((f) => f.id)], ["BLOCKED", ["panel-owner-only", "escalated"]]);
  // An escalation the panel doesn't take (high-risk) stops the run as before.
  const risky = branch(base(), (next) => (next.step === "port" ? escalated : null));
  const before = runLoop("a.b", both, { ...risky.deps, settle: () => null });
  assert.deepEqual([before.status, before.failures[0].id], ["BLOCKED", "escalated"]);
});

test("a capture point with no screen and no screen error makes a capture screenless", () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-run-"));
  writeFileSync(join(dir, "run.json"), "{}");
  mkdirSync(join(dir, "01-end"));
  writeFileSync(join(dir, "01-end", "state.json"), "{}");
  assert.equal(lacksScreens(dir), true);
  writeFileSync(join(dir, "01-end", "screen-error.txt"), "screencap failed\n");
  assert.equal(lacksScreens(dir), false);
  rmSync(join(dir, "01-end", "screen-error.txt"));
  writeFileSync(join(dir, "01-end", "screen.png"), "");
  assert.equal(lacksScreens(dir), false);
  assert.equal(lacksScreens(join(dir, "missing")), false);
});

test("before a port step it retakes a screenless RN capture once, and a failed retake doesn't stop the run", () => {
  const { calls, deps } = branch(base());
  let fail = true;
  const out = runLoop("a.b", both, {
    ...deps,
    capture: (args: string[], platform: "ios" | "android") => {
      calls.push(`capture ${args.join(" ")} ${platform}`);
      const status = fail ? "INFRA" : "PASS";
      fail = false;
      return ok(status);
    },
    screenless: (next: Next) => (next.platform === "ios" ? [["a.b", "skeleton"]] : []),
  });
  assert.equal(out.status, "PASS");
  assert.deepEqual(calls, [
    "plan",
    "scaffold",
    "tests skeleton ios",
    "capture a.b skeleton ios",
    "port skeleton ios",
    "tests skeleton android",
    "port skeleton android",
    "pr a.b-skeleton-android-20261120T000000Z",
  ]);
});

test("before each step it shuts down the platform the step doesn't use, and everything when it stops", () => {
  const { calls, deps } = branch(base());
  const idled: string[] = [];
  const out = runLoop("a.b", both, {
    ...deps,
    idle: (platform) => {
      idled.push(`${calls.length}:${platform}`);
      return platform === "ios" ? ["SIM"] : ["Pixel"];
    },
  });
  assert.equal(out.status, "PASS");
  // Before step n (calls.length = n): plan and scaffold use neither; an iOS step frees Android and the reverse.
  assert.deepEqual(idled, ["0:ios", "0:android", "1:ios", "1:android", "2:android", "3:android", "4:ios", "5:ios", "6:ios", "6:android", "7:ios", "7:android"]);
  assert.deepEqual((out.data.idled as Array<{ before: string }>).map((i) => i.before).slice(-2), ["pr", "stop"]);
  // A dry run touches no device.
  const dry: string[] = [];
  runLoop("a.b", { ...both, dryRun: true }, { ...branch(base()).deps, idle: (p) => (dry.push(p), []) });
  assert.deepEqual(dry, []);
});

test("a step's unused platforms are the other one, or both for a step with none", () => {
  assert.deepEqual(unusedPlatforms({ who: "agent", step: "port", platform: "ios" } as Next), ["android"]);
  assert.deepEqual(unusedPlatforms({ who: "agent", step: "port", platform: "android" } as Next), ["ios"]);
  assert.deepEqual(unusedPlatforms({ who: "agent", step: "plan" } as Next), ["ios", "android"]);
});

test("the run's state read waits out a GitHub drop instead of stopping the run", () => {
  const drop = new Stop("INFRA", { id: "gh-failed", message: 'gh pr list failed: Post "https://api.github.com/graphql": net/http: TLS handshake timeout' });
  let reads = 0;
  let waits = 0;
  const read = () => {
    reads++;
    if (reads < 3) throw drop;
    return "facts";
  };
  assert.equal(readThroughDrops(read, () => (waits++, true)), "facts");
  assert.equal(waits, 2);
  // Still down after the wait, or past the waits allowed: the drop stops the run as before.
  assert.throws(() => readThroughDrops(() => { throw drop; }, () => false), drop);
  assert.throws(() => readThroughDrops(() => { throw drop; }, () => true, 2), drop);
  // Anything but a network drop isn't waited on.
  const refused = new Stop("INFRA", { id: "gh-failed", message: "gh pr list failed: HTTP 401: Bad credentials" });
  let waited = false;
  assert.throws(() => readThroughDrops(() => { throw refused; }, () => (waited = true)), refused);
  assert.equal(waited, false);
});

test("a step the machine keeps failing waits for the Mac and runs again, up to MACHINE_RETRIES times", () => {
  // An RN capture that fails three times (one emulator restart, then two waits) and then passes.
  const fresh = () => ({ ...base(), flows: { "skeleton/ios": false, "skeleton/android": true }, referenceDevices: { android: "EMU" } });
  const facts = fresh();
  let fails = 3;
  const { calls, deps } = branch(facts);
  const capture = deps.capture;
  let waits = 0;
  let freed = 0;
  const out = runLoop("a.b", both, {
    ...deps,
    capture: (args: string[], platform: string) => {
      if (fails-- > 0) {
        calls.push(`capture ${args.join(" ")} ${platform}`);
        return ok("FAIL", [{ id: "flow-failed", message: "segment 02-MovementLibrary failed" }]);
      }
      return capture(args, platform as "ios" | "android");
    },
    recover: () => "EMU",
    waitUntilReady: () => (waits++, true),
    freeDisk: () => void freed++,
  });
  assert.equal(out.status, "PASS");
  assert.equal(calls.filter((c) => c === "capture a.b skeleton android").length, 4);
  assert.deepEqual([waits, freed], [2, 2]);
  assert.equal((out.data.ran as Array<{ retried?: string }>).filter((r) => r.retried === "machine").length, 2);

  // A Mac that never comes back (still offline when unlocked) stops the run as before.
  const stubborn = branch(fresh());
  const stopped = runLoop("a.b", both, { ...stubborn.deps, capture: () => ok("INFRA", [{ id: "driver-failed", message: "hung" }]), recover: () => "EMU", waitUntilReady: () => false });
  assert.deepEqual([stopped.status, stopped.failures[0].id], ["INFRA", "driver-failed"]);
  // A failure that keeps coming back stops after MACHINE_RETRIES waits.
  const forever = branch(fresh());
  const gaveUp = runLoop("a.b", both, { ...forever.deps, capture: () => ok("INFRA", [{ id: "driver-failed", message: "hung" }]), recover: () => "EMU", waitUntilReady: () => true });
  assert.equal(gaveUp.status, "INFRA");
});

test("in parallel lanes, Android's tests run beside iOS's; only their deferred lock waits for iOS's", () => {
  const f = base();
  const tests = (checkpoint: string, platform: "ios" | "android") => ({ who: "agent" as const, step: "tests" as const, checkpoint, platform, command: "x", reason: "r" });
  assert.equal(laneHold(tests("skeleton", "android"), f, false), null, "the agent starts at once");
  assert.match(laneHold(tests("skeleton", "android"), f, true) ?? "", /iOS lane to lock skeleton's tests/);
  assert.equal(laneHold(tests("skeleton", "android"), { ...f, tested: { "skeleton/ios": "t" } }, true), null);
  assert.equal(laneHold(tests("skeleton", "ios"), f, true), null);
  assert.equal(laneHold({ ...tests("skeleton", "android"), step: "port" }, f, true), null);

  // The agent writes and checks the tests and defers the lock; the lane holds without using up
  // steps until iOS locks, then locks them itself, and the port follows.
  const facts = { ...base(), planned: "p", scaffolded: "s" };
  const { calls, deps } = branch(facts);
  const deferred = new Set<string>();
  let polls = 0;
  const out = runLoop("a.b", { platforms: ["android"], until: null, maxSteps: 4, dryRun: false, lane: true }, {
    ...deps,
    agent: (next) => {
      if (next.step !== "tests") return deps.agent(next);
      calls.push(`tests ${next.checkpoint} ${next.platform}`);
      deferred.add(`${next.checkpoint}/${next.platform}`);
      return ok();
    },
    deferredLock: (next) => deferred.has(`${next.checkpoint}/${next.platform}`),
    holdFor: (next, current) => {
      if (polls >= 5) current.tested["skeleton/ios"] = "t";
      return laneHold(next, current, deferred.has(`${next.checkpoint}/${next.platform}`));
    },
    waitForLane: () => (polls++, true),
    lockTests: (next) => {
      calls.push(`lock ${next.checkpoint} ${next.platform}`);
      deferred.delete(`${next.checkpoint}/${next.platform}`);
      facts.tested[`${next.checkpoint}/${next.platform}`] = "t";
      return ok();
    },
  });
  assert.equal(polls, 5);
  assert.deepEqual(calls.slice(0, 2), ["tests skeleton android", "lock skeleton android"]);
  assert.ok(calls.includes("port skeleton android"));
  assert.equal(out.status, "PASS", JSON.stringify(out.failures));
  assert.equal(out.data.ran.find((r: { lock?: string }) => r.lock)?.lock, "deferred");

  // An agent try that failed before the one that deferred the lock doesn't use up the lock's tries
  // (guide.index intro-card: a worker that exited at once, then one that deferred).
  const retried = { ...base(), planned: "p", scaffolded: "s" };
  const again = branch(retried);
  const deferredAgain = new Set<string>();
  let agentTries = 0;
  let held = 0;
  const relocked = runLoop("a.b", { platforms: ["android"], until: null, maxSteps: 6, dryRun: false, lane: true }, {
    ...again.deps,
    agent: (next) => {
      if (next.step !== "tests") return again.deps.agent(next);
      if (++agentTries === 1) return ok("FAIL");
      deferredAgain.add(`${next.checkpoint}/${next.platform}`);
      return ok();
    },
    deferredLock: (next) => deferredAgain.has(`${next.checkpoint}/${next.platform}`),
    holdFor: (next, current) => {
      if (held >= 1) current.tested["skeleton/ios"] = "t";
      return laneHold(next, current, deferredAgain.has(`${next.checkpoint}/${next.platform}`));
    },
    waitForLane: () => (held++, true),
    lockTests: (next) => {
      again.calls.push(`lock ${next.checkpoint} ${next.platform}`);
      deferredAgain.delete(`${next.checkpoint}/${next.platform}`);
      retried.tested[`${next.checkpoint}/${next.platform}`] = "t";
      return ok();
    },
  });
  assert.equal(agentTries, 2);
  assert.ok(again.calls.includes("lock skeleton android"), JSON.stringify(relocked.failures));
  assert.notEqual(relocked.failures[0]?.id, "no-progress");

  // The iOS lane stopped: the hold can't lift, so the lane stops instead of waiting forever.
  const dead = branch({ ...base(), planned: "p", scaffolded: "s" });
  const stopped = runLoop("a.b", { platforms: ["android"], until: null, maxSteps: 4, dryRun: false, lane: true }, { ...dead.deps, holdFor: () => "the iOS lane", waitForLane: () => false });
  assert.deepEqual([stopped.status, stopped.failures[0].id], ["BLOCKED", "lane-stopped"]);
});

test("a lane leaves the other platform's devices alone", () => {
  const idled: string[] = [];
  const { deps } = branch(base());
  runLoop("a.b", { platforms: ["ios"], until: null, maxSteps: 40, dryRun: false, lane: true }, { ...deps, idle: (p) => (idled.push(p), []) });
  assert.ok(!idled.includes("android"));
  const solo: string[] = [];
  const other = branch(base());
  runLoop("a.b", { platforms: ["ios"], until: null, maxSteps: 40, dryRun: false }, { ...other.deps, idle: (p) => (solo.push(p), []) });
  assert.ok(solo.includes("android"));
});

test("the feature planned ahead: the first not accepted, reachable and not started, never the current one", () => {
  const c = (feature: string, accepted = false, blocked = false) => ({ feature, accepted, blocked });
  const list = [c("timeline.index", true), c("task.guide"), c("menu.index", false, true), c("search.index"), c("profile.index")];
  assert.equal(aheadFeature(list, "task.guide", () => false), "search.index");
  assert.equal(aheadFeature(list, "task.guide", (f) => f === "search.index"), "profile.index", "a started feature has its own run");
  assert.equal(aheadFeature([c("a.b", true), c("x.y")], "x.y", () => false), null);
});

test("a plan-ahead run uses no device and shuts none down", () => {
  const idled: string[] = [];
  const { deps } = branch(base());
  const out = runLoop("a.b", { ...both, until: "plan", ahead: true }, { ...deps, idle: (p) => (idled.push(p), [`${p}-1`]) });
  assert.equal(out.status, "PASS");
  assert.deepEqual(idled, []);
  // Without --ahead the same run frees both platforms before the plan and at the stop.
  runLoop("a.b", { ...both, until: "plan" }, { ...branch(base()).deps, idle: (p) => (idled.push(p), []) });
  assert.ok(idled.length > 0);
});

test("the PR's failed local checks go to the port agent of each affected platform, then the PR is opened again", () => {
  const facts = { ...base(), planned: "p", scaffolded: "s", tested: { "skeleton/ios": "t", "skeleton/android": "t" }, committed: { "skeleton/ios": "c", "skeleton/android": "c" }, lastRun: "a.b-skeleton-android-20261120T000000Z" };
  const { calls, deps } = branch(facts);
  const inputs: string[] = [];
  const agent = deps.agent;
  let opens = 0;
  const lintFailed = { id: "check-failed", check: "lint-kotlin", message: "Kotlin lint: rn2native lint failed", artifact: "evidence/ci/x/lint-kotlin.log" };
  const out = runLoop("a.b", both, {
    ...deps,
    agent: (next) => (inputs.push(next.input ?? ""), agent(next)),
    prOpen: (runId) => (++opens === 1 ? (calls.push(`pr ${runId}`), ok("FAIL", [lintFailed])) : deps.prOpen(runId)),
  });
  assert.equal(out.status, "PASS");
  assert.deepEqual(calls, ["pr a.b-skeleton-android-20261120T000000Z", "port skeleton android", "pr a.b-skeleton-android-20261120T000000Z"]);
  assert.match(inputs[0], /^a\.b skeleton android\n\nRepair: .*\n- Kotlin lint: rn2native lint failed \(log: evidence\/ci\/x\/lint-kotlin\.log\)/s);
  assert.equal((out.data.ran as Array<{ repair?: string }>)[1].repair, "checks");
});

test("checks about both platforms repair both; failures that aren't local checks repair nothing", () => {
  const facts = { ...base(), checkpoints: [{ name: "skeleton", platforms: ["ios", "android"] as Array<"ios" | "android">, repair: false }, { name: "list", platforms: ["ios"] as Array<"ios" | "android">, repair: false }] };
  const generated = [{ id: "check-failed", check: "generated", message: "Generated code: stale" }];
  assert.deepEqual(checkRepairs("a.b", facts, generated, ["ios", "android"]).map((n) => `${n.checkpoint} ${n.platform}`), ["list ios", "skeleton android"]);
  assert.deepEqual(checkRepairs("a.b", facts, [{ id: "check-failed", check: "lint-swift", message: "m" }], ["ios", "android"]).map((n) => n.platform), ["ios"]);
  assert.deepEqual(checkRepairs("a.b", facts, [{ id: "gh-failed", message: "m" }], ["ios", "android"]), []);
});
