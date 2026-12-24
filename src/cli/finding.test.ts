import assert from "node:assert/strict";
import { test } from "node:test";

import "./gate.ts";
import { unanswerable } from "./finding.ts";
import type { Answer, Rejection } from "./review.ts";

test("only a plain finding from the last review can be answered, once", () => {
  const finding = { id: "finding", finding_id: "parity-1", message: "p", review: "parity" };
  assert.equal(unanswerable(finding, "parity-1", 6, []), null);
  assert.equal(unanswerable(undefined, "parity-9", 6, [])?.id, "finding-unknown");
  assert.equal(unanswerable({ ...finding, id: "disputed-finding", answer: "A1" }, "parity-1", 6, [])?.id, "finding-disputed");
  assert.equal(unanswerable({ ...finding, needs: "plan" }, "parity-1", 6, [])?.id, "finding-outside");
  const answered = { id: "A1", cycle: 6, finding_id: "parity-1" } as Answer;
  assert.equal(unanswerable(finding, "parity-1", 6, [answered])?.id, "finding-answered");
  // The same id in a later review is a new finding.
  assert.equal(unanswerable(finding, "parity-1", 7, [answered]), null);
});

test("the owner rejects any finding of the last review once, and only at a TTY", async () => {
  const { unrejectable, finding } = await import("./finding.ts");
  const disputed = { id: "disputed-finding", finding_id: "arch-1", message: "m", review: "arch", answer: "A1" };
  assert.equal(unrejectable(disputed, "arch-1", 10, []), null);
  assert.equal(unrejectable(undefined, "arch-2", 10, [])?.id, "finding-unknown");
  const rejected = { id: "R1", cycle: 10, finding_id: "arch-1" } as Rejection;
  assert.equal(unrejectable(disputed, "arch-1", 10, [rejected])?.id, "finding-rejected");
  assert.equal(unrejectable(disputed, "arch-1", 11, [rejected]), null);
  assert.throws(() => finding(["reject", "run", "arch-1", "--reason", "r"], false), (e: { failure?: { id: string } }) => e.failure?.id === "tty-required");
});

test("a rejected finding leaves the next review's previous and answers, and enters rejected", async () => {
  const { packetAnswers, packetRejections, previousFindings } = await import("./review.ts");
  const f = { severity: "major" as const, rule: "IOS-ARCH-003", rn_ref: null, locations: ["ios/A.swift:13"], problem: "P.", fix: "F." };
  const rejection: Rejection = { id: "R1", cycle: 10, finding_id: "arch-1", kind: "arch", finding: f, answer: "A1", reason: "Swift synthesizes the keyed form.", at: "x" };
  const answer = { id: "A1", cycle: 8, finding_id: "arch-1", kind: "arch", finding: f, note: "N.", ref: "ios/A.swift:13", at: "x" } as Answer;
  const before = { base: "b", tree: "t", cycle: 10, findings: [{ ...f, finding_id: "arch-1" }, { ...f, finding_id: "arch-2" }] };
  assert.deepEqual(previousFindings(before, "arch", [rejection]).map((p) => p.finding_id), ["arch-2"]);
  // The same id in another cycle is another finding.
  assert.equal(previousFindings({ ...before, cycle: 11 }, "arch", [rejection]).length, 2);
  assert.deepEqual(packetAnswers([answer], "arch", [rejection]), []);
  assert.equal(packetAnswers([answer], "arch", []).length, 1);
  assert.deepEqual(packetRejections([rejection], "arch"), [{ id: "R1", finding: { problem: "P.", fix: "F.", locations: ["ios/A.swift:13"], rule: "IOS-ARCH-003", rn_ref: null }, reason: "Swift synthesizes the keyed form." }]);
  assert.deepEqual(packetRejections([rejection], "parity"), []);
});
