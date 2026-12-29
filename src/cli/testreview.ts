// The test review (tooling-contract.md §6, #39): before a checkpoint's tests are locked, a read-only
// reviewer checks them against the checkpoint's plan lines and the RN code they cite. Locked tests
// are the spec and only the owner can change them (`rn2native tests relock`), so this is the last cheap
// moment to catch a missing, unsupported, weak or misleading test.
//
// `tests check` runs it once everything else passes. Findings from the first review fail the check
// so the test writer repairs; findings still there after the second review are accepted, recorded in
// the lock and shown in the PR body, so they're never silently dropped.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, findSecrets } from "./account.ts";
import { agentRun } from "./agent.ts";
import { findFeature, loadManifest } from "./manifest.ts";
import { planPath, sha256 } from "./lock.ts";
import { featurePaths } from "./paths.ts";
import { checkpointsOf, refExists, refsOf } from "./plan.ts";
import type { Failure, Status } from "./result.ts";
import { type Finding, extractReview, toFailure, validateReview } from "./review.ts";
import { writeArtifact } from "./util.ts";

/** What a test-review finding cites (port-review `kind: tests`). */
export const TEST_RULES: Record<string, string> = {
  "TEST-UNCOVERED": "a behavior or edge line of the checkpoint has no test",
  "TEST-UNSUPPORTED": "a test asserts something neither its plan line nor the cited RN code says",
  "TEST-WEAK": "a test would still pass on a wrong implementation",
  "TEST-MISLEADING": "a test's name or comment misdescribes what it checks",
  "TEST-FLOW": "the flow doesn't reliably reach or screenshot a capture point in the state it names",
};

/** Reviews before the findings are accepted instead of failing the check. */
export const REVIEW_ROUNDS = 2;

export type ReviewState = { round: number; hash: string; findings: Finding[] };

/** Whether this review lets the check pass, and the state to keep for the next one. */
export const reviewRound = (previous: ReviewState | undefined, hash: string, findings: Finding[]): { pass: boolean; state: ReviewState } => {
  const round = (previous?.round ?? 0) + 1;
  return { pass: !findings.length || round >= REVIEW_ROUNDS, state: { round, hash, findings } };
};

/** The hash a review is recorded against: the same file hashes `tests lock` locks. */
export const reviewHash = (files: Record<string, string>) => sha256(JSON.stringify(files));

type Scope = { feature: string; checkpoint: string; platform: "ios" | "android"; root: string };

/** One review of the scope's tests: packet, reviewer, validation with one retry. */
export const reviewTests = (scope: Scope, dir: string, files: string[]): { status: Status; findings: Finding[]; failures: Failure[] } => {
  // Nothing secret goes to a model (AGENTS.md).
  const secrets = files.flatMap((file) => findSecrets(readFileSync(join(scope.root, file), "utf8"), accountSecrets()));
  if (secrets.length) return { status: "BLOCKED", findings: [], failures: [{ id: "redaction", message: `the tests look like they hold a secret (${[...new Set(secrets)].join(", ")}); nothing was sent` }] };
  const cp = checkpointsOf(scope.root, scope.feature).find((c) => c.name === scope.checkpoint)!;
  const feature = findFeature(loadManifest(scope.root), scope.feature);
  const packet = {
    kind: "tests",
    scope: `${scope.feature} ${scope.checkpoint} ${scope.platform}`,
    checkpoint: scope.checkpoint,
    plan: planPath(scope.feature),
    tests: files,
    interface: featurePaths(scope.feature, scope.platform).interface,
    reference: [...new Set([...refsOf(cp), ...feature.rn_sources])],
    rules: TEST_RULES,
  };
  const reviewDir = join(dir, "review");
  const packetPath = join(reviewDir, "packet.json");
  writeArtifact(join(scope.root, packetPath), JSON.stringify(packet, null, 2));
  const base = `Review the packet ${packetPath}. Paths are relative to the repository root (your working directory). The checkpoint is "${scope.checkpoint}".`;
  const rules = new Set(Object.keys(TEST_RULES));
  let prompt = base;
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const agent = agentRun(["--skill", "port-review", "--role", "reviewer-high-risk", "--prompt", prompt], scope.root);
    if (agent.status !== "PASS") return { status: agent.status, findings: [], failures: agent.failures.map((f) => ({ ...f, message: `test review: ${f.message}` })) };
    const output = String(agent.data.output ?? "");
    const artifact = join(reviewDir, `output-${attempt}.txt`);
    writeArtifact(join(scope.root, artifact), output);
    const checked = validateReview(extractReview(output), rules, refExists(scope.root));
    if (!checked.errors.length)
      return { status: "PASS", findings: checked.findings, failures: checked.findings.map((f) => ({ ...toFailure("tests", f, artifact), id: "test-finding" })) };
    errors = checked.errors;
    prompt = `${base}\nYour previous answer was rejected: ${errors.join("; ")}. Answer again with only the rn2native-review/1 JSON.`;
  }
  return { status: "INVALID", findings: [], failures: [{ id: "reviewer-invalid", message: `test review: ${errors.join("; ")}`, artifact: reviewDir }] };
};
