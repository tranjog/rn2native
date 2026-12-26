// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { nextCheckpoint, renderSummary } from "./commit.ts";
import type { Flow } from "./manifest.ts";
import { manifestYaml } from "../parity/manifest.ts";
import { acceptInManifest, acceptedOnMain, issueOf, prOpenRunId, renderBody, renderFollowUpBody } from "./pr.ts";

const MANIFEST = `features:
  - feature: timeline.index
    risk: high
    status: { ios: pending, android: in-progress }

  - feature: menu.index
    status: { ios: pending, android: pending }

flows:
  - id: help
    kind: maestro
    human: { ios: pending, android: pending }
`;

test("accepting edits only the named entry's line and keeps the format", () => {
  const out = acceptInManifest(MANIFEST, "feature", "timeline.index", "status", ["ios", "android"]);
  assert.match(out, /  - feature: timeline.index\n    risk: high\n    status: \{ ios: accepted, android: accepted \}\n/);
  assert.match(out, /  - feature: menu.index\n    status: \{ ios: pending, android: pending \}/);
  const flow = acceptInManifest(MANIFEST, "id", "help", "human", ["ios"]);
  assert.match(flow, /human: \{ ios: accepted, android: pending \}/);
  assert.equal(out.split("\n").length, MANIFEST.split("\n").length);
  assert.throws(() => acceptInManifest(MANIFEST, "id", "missing", "human", ["ios"]));
});

test("a status written as a block map, as `manifest draft --write` once did, is accepted in place too", () => {
  const block = "features:\n  - feature: login.index\n    status:\n      ios: pending\n      android: pending\n  - feature: welcome.index\n    status:\n      ios: pending\n      android: pending\n";
  const out = acceptInManifest(block, "feature", "login.index", "status", ["ios", "android"]);
  assert.equal(out, block.replace("ios: pending\n      android: pending", "ios: accepted\n      android: accepted"));
});

test("manifest draft writes each status and human as the inline map accepting edits", () => {
  const text = manifestYaml({ features: [{ feature: "a.b", status: { ios: "pending", android: "pending" } }], flows: [{ id: "f", human: { ios: "pending", android: "pending" } }] });
  assert.match(text, /    status: \{ ios: pending, android: pending \}\n/);
  assert.match(text, /    human: \{ ios: pending, android: pending \}\n/);
  assert.match(acceptInManifest(text, "feature", "a.b", "status", ["ios"]), /status: \{ ios: accepted, android: pending \}/);
});

test("the next checkpoint is the plan's first one not committed on the platform", () => {
  const committed = new Set(["skeleton", "unlock-card"]);
  assert.equal(nextCheckpoint(["skeleton", "unlock-card", "flow-card"], (cp) => committed.has(cp)), "flow-card");
  assert.equal(nextCheckpoint(["skeleton", "unlock-card"], (cp) => committed.has(cp)), null);
});

test("the summary lists gates, runs, decisions and an escalation", () => {
  const md = renderSummary({
    run: { run_id: "r1", feature: "timeline.index", checkpoint: "skeleton", platform: "ios", device: "SIM", write: [], read: [], started_at: "2026-11-14T10:00:00Z" },
    head: "0123456789abcdef",
    planSha: "abc",
    history: [{ cycle: 1, through: "review", status: "PASS", gate: "review", failures_total: 0, tree: "t", at: "x" }],
    last: { status: "PASS", gate: "review", failures: [], failures_total: 0, data: {
        gates: { integrity: "PASS", visual: "SKIPPED" },
        durations: { integrity: 7 },
        repair_cycle: 1,
        tooling_sha: "tool",
        journey: { flows: ["help"] },
        review: { noted: [{ kind: "parity", finding_id: "parity-2", severity: "minor", reason: "minor", problem: "Bounce.", locations: ["ios/S.swift:23"] }] },
      },
    },
    decisions: ["`timeline.index-bug-1` (fix): x"],
    escalation: { reason: "infra", note: "sim gone" },
    answers: [
      {
        id: "A1",
        cycle: 6,
        finding_id: "parity-1",
        kind: "parity",
        finding: { severity: "major", rule: null, rn_ref: null, locations: ["a:1"], problem: "Reports aren't loaded.", fix: "f" },
        note: "They're in the progress document read on mount.",
        ref: "ios/A.swift:1",
        at: "x",
      },
    ],
    rejections: [
      {
        id: "R1",
        cycle: 10,
        finding_id: "arch-1",
        kind: "arch",
        finding: { severity: "major", rule: "IOS-ARCH-003", rn_ref: null, locations: ["a:1"], problem: "Codable rejects the keyed form.", fix: "f" },
        answer: "A1",
        reason: "Swift synthesizes the keyed form.",
        at: "x",
      },
    ],
  });
  for (const part of ["## Noted review findings", "- parity minor: Bounce. (`ios/S.swift:23`)", "## Answered review findings", "`A1` (parity review, gate 6, parity-1): Reports aren't loaded.", "Answer: They're in the progress document read on mount. (`ios/A.swift:1`)", "## Rejected review findings", "- `R1` (arch review, gate 10, arch-1): Codable rejects the keyed form.", "  - Rejected: Swift synthesizes the keyed form."])
    assert.ok(md.includes(part), part);
  for (const part of ["# timeline.index · skeleton · ios", "| integrity | PASS | 7 |", "| visual | SKIPPED |  |", "| 1 | review | review | PASS | 0 |", "`help`", "timeline.index-bug-1", "**Escalated:** `infra`: sim gone", "`0123456789ab`"])
    assert.ok(md.includes(part), part);
});

test("the PR body has the plan, decisions, gates, and a section per flow with its checks", () => {
  const plan = "# timeline.index\n\n## skeleton\n- decision: timeline.index-bug-1 | fix | No placeholder card | reference/rn/app/a.tsx:3\n- state: timeline.index.loading\n";
  const help: Flow = { id: "help", kind: "maestro", checks: ["Help opens"] };
  const manual: Flow = { id: "bio", kind: "manual", journey: "Sign in with Face ID", checks: [] };
  const body = renderBody({
    feature: "timeline.index",
    plan,
    scopes: [
      {
        checkpoint: "skeleton",
        platform: "ios",
        run: null,
        gate: "PASS (review)",
        cycles: 3,
        journey: ["help"],
        noted: [{ kind: "arch", finding_id: "arch-2", severity: "major", reason: "outside-changes", problem: "Q.", locations: ["ios/B.swift:4"] }],
        answers: [{ id: "A1", cycle: 6, finding_id: "parity-1", kind: "parity", finding: { severity: "major", rule: null, rn_ref: null, locations: ["a:1"], problem: "P.", fix: "f" }, note: "N.", ref: "ios/A.swift:1", at: "x" }],
        rejections: [{ id: "R1", cycle: 10, finding_id: "arch-1", kind: "arch", finding: { severity: "major", rule: null, rn_ref: null, locations: ["a:1"], problem: "Q2.", fix: "f" }, answer: null, reason: "Wrong.", at: "x" }],
      },
      { checkpoint: "skeleton", platform: "android", run: null, gate: "PASS (review)", cycles: 1, journey: [] },
    ],
    escalations: [],
    flows: [
      { flow: help, platforms: ["ios", "android"] },
      { flow: manual, platforms: ["ios"] },
    ],
    guarded: [{ id: "launch", kind: "maestro" }],
  });
  for (const part of ["## Plan", "skeleton", "`timeline.index-bug-1` (fix, skeleton): No placeholder card", "| skeleton | ios | PASS (review) | 3 | `evidence/timeline.index/skeleton/ios/summary.md` |", "## Flow: help (maestro)", "journey gate on: ios", "- [ ] Help opens", "## Flow: bio (manual)", "Journey: Sign in with Face ID.", "- `timeline.index-bug-1`: No placeholder card", "- [ ] `launch`: run it again", "## Answered review findings", "- [ ] skeleton on ios, `A1` (parity): P. Answer: N. (`ios/A.swift:1`)", "- [ ] skeleton on ios, arch major (outside the reviewed changes): Q. (`ios/B.swift:4`)", "## Rejected review findings", "- skeleton on ios, `R1` (arch): Q2. Rejected: Wrong."])
    assert.ok(body.includes(part), part);
});

test("the PR body lists the panel's choices for the owner to confirm, and marks the escalations they settled", () => {
  const plan = "# a.b\n\n## skeleton\n- state: a.b.shown\n";
  const choice = {
    id: "skeleton-ios-1",
    at: "x",
    checkpoint: "skeleton",
    platform: "ios",
    escalation: { run_id: "r1", reason: "protected-change", note: "the test pins the old copy", url: null },
    summary: "s",
    options: [
      { id: "A", action: "relock" as const, title: "Expect RN's copy", change: "c", files: ["t.swift"], keeps_checks: true, why: "rn.tsx:3" },
      { id: "B", action: "port" as const, title: "Port as the test says", change: "c", files: [], keeps_checks: true, why: "t.swift:9" },
    ],
    recommended: "A",
    votes: [
      { role: "panel-voter-a", model: "openrouter/z-ai/glm-5.3-flash", vote: "A", why: "w", concerns: "" },
      { role: "panel-voter-b", model: "", vote: null, why: "", concerns: "" },
    ],
    chosen: "A",
    rule: "majority" as const,
    commits: ["abc1234def"],
  };
  const body = renderBody({ feature: "a.b", plan, scopes: [], escalations: [{ checkpoint: "skeleton", platform: "ios", reason: "protected-change", note: "the test pins the old copy", run_id: "r1" }], choices: [choice], flows: [], guarded: [] });
  for (const part of [
    "## Panel choices",
    "- [ ] `skeleton-ios-1` skeleton on ios, `protected-change`: the test pins the old copy",
    "**Took A (relock): Expect RN's copy**. Majority (proposer: A; panel-voter-a (glm-5.3-flash): A, panel-voter-b: abstained). Commits: `abc1234`.",
    "  - B (port): Port as the test says — t.swift:9",
    "`protected-change`: the test pins the old copy (settled by panel choice `skeleton-ios-1`)",
  ])
    assert.ok(body.includes(part), part);
  assert.ok(!renderBody({ feature: "a.b", plan, scopes: [], escalations: [], flows: [], guarded: [] }).includes("## Panel choices"));
});

test("pr open takes a checkpoint run id, and says so when given a feature name", () => {
  assert.equal(prOpenRunId("timeline.index-session-expiry-android-20261119T223933Z"), "timeline.index-session-expiry-android-20261119T223933Z");
  assert.throws(() => prOpenRunId("timeline.index"), /isn't a checkpoint run id; pass the run_id of the feature's last checkpoint/);
});

test("a feature main accepts on both platforms gets a follow-up PR", () => {
  const repo = mkdtempSync(join(tmpdir(), "rn2native-followup-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "docs/parity-manifest.yaml"), MANIFEST.replace("{ ios: pending, android: pending }", "{ ios: accepted, android: accepted }"));
  git("add", ".");
  git("commit", "-q", "-m", "manifest");
  assert.equal(acceptedOnMain(repo, "menu.index"), true, "both platforms accepted on main: its PR merged");
  assert.equal(acceptedOnMain(repo, "timeline.index"), false, "android still in progress");
  assert.equal(acceptedOnMain(repo, "no.such"), false);

  const body = renderFollowUpBody(
    "timeline.index",
    [{ sha: "1e68ce3", subject: "decision: 7 approved as proposed", trailers: ["Port-Decision: timeline.index/timeline.index-bug-1"] }],
    "checks",
  );
  assert.match(body, /^Follow-up to `timeline.index`, which main already accepts/);
  assert.match(body, /- `1e68ce3` decision: 7 approved as proposed\n {2}- `Port-Decision: timeline.index\/timeline.index-bug-1`/);
  assert.match(body, /## Checks\n\nchecks\n/);  assert.doesNotMatch(body, /Closes #/);
  // A repair from an issue closes it when the follow-up merges.
  assert.match(renderFollowUpBody("timeline.index", [], "checks", [213]), /merged, such as .*\n\nCloses #213\.\n\n## Commits/);
  assert.deepEqual([issueOf("issue-213-repair-1"), issueOf("pr-210-repair-1"), issueOf("skeleton")], [[213], [], []]);
});
