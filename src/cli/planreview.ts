// The plan review (#37): `plan check` validates a plan's format, its states and that each cited line
// exists, but not that the line is true. The plan is the spec, and a wrong line becomes a locked
// wrong test, so once a plan passes the format checks a read-only reviewer (port-review `kind: plan`)
// reads each line against the code it cites.
//
// Only lines not yet reviewed clean are sent (a line's key is its text, citation and the cited
// code), so re-checking a plan after `rn2native pr feedback` costs nothing for the lines that stayed.
// Findings from the first review fail the check, for port-plan to repair; findings still there on the
// second stop the pipeline with BLOCKED plan-review, for the owner.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets, findSecrets } from "./account.ts";
import { agentRun } from "./agent.ts";
import { sha256 } from "./lock.ts";
import { type Plan, codeAround, planLineRef, refExists } from "./plan.ts";
import type { Failure, Status } from "./result.ts";
import { type Finding, extractReview, toFailure, validateReview } from "./review.ts";
import { writeArtifact } from "./util.ts";

export const PLAN_RULES: Record<string, string> = {
  "PLAN-WRONG": "the cited code contradicts the line (fix gives the correct reading)",
  "PLAN-UNSUPPORTED": "the cited code doesn't show what the line says",
};

/** Reviews before remaining findings stop the pipeline instead of failing the check. */
export const PLAN_REVIEW_ROUNDS = 2;
const AROUND = 10;

export type PlanReviewState = { round: number; reviewed: string[]; findings: Finding[] };

export type ReviewLine = { line: number; kind: string; text: string; ref: string; key: string; code: string };

/** The plan's lines that cite code, each with the code around its citation and its review key. */
export const reviewLines = (root: string, plan: Plan): ReviewLine[] =>
  plan.checkpoints.flatMap((cp) =>
    cp.lines.flatMap((l) => {
      const ref = planLineRef(l);
      const code = ref ? codeAround(root, ref, AROUND) : null;
      if (!ref || !code || !("text" in l)) return [];
      const numbered = code.lines.map((text, i) => `${code.from + i}: ${text}`).join("\n");
      return [{ line: l.line, kind: l.kind, text: l.text, ref, key: sha256(`${l.kind}\n${l.text}\n${ref}\n${numbered}`), code: numbered }];
    }),
  );

const statePath = (feature: string) => join("evidence/.rn2native/plan-review", `${feature}.json`);

export const readReviewState = (root: string, feature: string): PlanReviewState => {
  const path = join(root, statePath(feature));
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as PlanReviewState) : { round: 0, reviewed: [], findings: [] };
};

/** The outcome of a round: pass, repair (FAIL) or the owner's (BLOCKED), and the state to keep. */
export const planReviewRound = (previous: PlanReviewState, lines: ReviewLine[], findings: Finding[], planFile: string): { status: Status; state: PlanReviewState } => {
  const onPlan = (loc: string) => loc.startsWith(`${planFile}:`);
  // A finding that names no plan line could be about any of them: none counts as reviewed clean.
  const unplaced = findings.some((f) => !f.locations.some(onPlan));
  const flagged = new Set(findings.flatMap((f) => f.locations.filter(onPlan).map((loc) => Number(loc.split(":").pop()))));
  const clean = unplaced ? [] : lines.filter((l) => !flagged.has(l.line)).map((l) => l.key);
  const reviewed = [...new Set([...previous.reviewed, ...clean])];
  if (!findings.length) return { status: "PASS", state: { round: 0, reviewed, findings: [] } };
  const round = previous.round + 1;
  return { status: round >= PLAN_REVIEW_ROUNDS ? "BLOCKED" : "FAIL", state: { round, reviewed, findings } };
};

/** Reviews the plan's unreviewed lines; PASS with nothing to send. */
export const reviewPlan = (root: string, feature: string, plan: Plan, planFile: string): { status: Status; failures: Failure[] } => {
  const previous = readReviewState(root, feature);
  const lines = reviewLines(root, plan).filter((l) => !previous.reviewed.includes(l.key));
  if (!lines.length) return { status: "PASS", failures: [] };
  const secrets = findSecrets(readFileSync(join(root, planFile), "utf8"), accountSecrets());
  if (secrets.length) return { status: "BLOCKED", failures: [{ id: "redaction", message: `the plan looks like it holds a secret (${[...new Set(secrets)].join(", ")}); nothing was sent` }] };
  const dir = join("evidence/.rn2native/plan-review", `${feature}-${Date.now()}`);
  const packetPath = join(dir, "packet.json");
  writeArtifact(join(root, packetPath), JSON.stringify({ kind: "plan", plan: planFile, lines: lines.map(({ key: _key, ...l }) => l), rules: PLAN_RULES }, null, 2));
  const base = `Review the packet ${packetPath}. Paths are relative to the repository root (your working directory).`;
  const rules = new Set(Object.keys(PLAN_RULES));
  let prompt = base;
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const agent = agentRun(["--skill", "port-review", "--role", "reviewer-high-risk", "--prompt", prompt], root);
    if (agent.status !== "PASS") return { status: agent.status, failures: agent.failures.map((f) => ({ ...f, message: `plan review: ${f.message}` })) };
    const output = String(agent.data.output ?? "");
    const artifact = join(dir, `output-${attempt}.txt`);
    writeArtifact(join(root, artifact), output);
    const checked = validateReview(extractReview(output), rules, refExists(root));
    if (!checked.errors.length) {
      const { status, state } = planReviewRound(previous, lines, checked.findings, planFile);
      writeArtifact(join(root, statePath(feature)), JSON.stringify(state, null, 2));
      const id = status === "BLOCKED" ? "plan-review" : "plan-finding";
      return { status, failures: checked.findings.map((f) => ({ ...toFailure("plan", f, artifact), id })) };
    }
    errors = checked.errors;
    prompt = `${base}\nYour previous answer was rejected: ${errors.join("; ")}. Answer again with only the rn2native-review/1 JSON.`;
  }
  return { status: "INVALID", failures: [{ id: "reviewer-invalid", message: `plan review: ${errors.join("; ")}`, artifact: dir }] };
};
