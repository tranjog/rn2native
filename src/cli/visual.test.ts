import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolve } from "./agent.ts";
import { deviceMismatch, extractVerdict, maskDraws, route, triageVerdict, validateVerdict, verdictKey } from "./visual.ts";
import { secretBoxes } from "../parity/screen.ts";

const difference = (severity: string) => ({ region: "sign-in button", bbox_pct: [0.1, 0.7, 0.9, 0.8], severity, description: "narrower", fixable: true });

test("an rn2native-vision/1 answer is validated", () => {
  const ok = { schema: "rn2native-vision/1", verdict: "FAIL", differences: [difference("major")] };
  assert.deepEqual(validateVerdict(extractVerdict(`Here it is:\n${JSON.stringify(ok)}\n`)).errors, []);
  assert.ok(validateVerdict(null).errors.length);
  assert.ok(validateVerdict({ verdict: "MAYBE", differences: [] }).errors.some((e) => e.includes("verdict")));
  assert.ok(validateVerdict({ verdict: "FAIL", differences: [{ ...difference("major"), bbox_pct: [0, 0, 2, 1] }] }).errors.some((e) => e.includes("bbox_pct")));
  assert.ok(validateVerdict({ verdict: "FAIL", differences: [difference("huge")] }).errors.some((e) => e.includes("severity")));
});

test("blocker and major differences fail, minor ones are noted, allowed deviations don't count", () => {
  const { failing, noted } = triageVerdict({
    verdict: "FAIL",
    differences: [difference("blocker"), difference("major"), difference("minor"), difference("allowed-platform-deviation")] as never,
  });
  assert.deepEqual(failing.map((d) => d.severity), ["blocker", "major"]);
  assert.deepEqual(noted.map((d) => d.severity), ["minor"]);
});

test("masks cover the status bar and the secret boxes, scaled from the hierarchy's points", () => {
  const draws = maskDraws(1206, 2622, { top: 0.07, bottom: 0 }, { root: [402, 874], boxes: [[20, 300, 382, 352]], hierarchy: true });
  assert.deepEqual(draws, ["rectangle 0,0 1206,184", "rectangle 60,900 1146,1056"]);
});

test("only elements holding an account secret are boxed; the root sets the coordinate space", () => {
  const csv = [
    "element_num,depth,attributes,parent_num",
    '1,1,"accessibilityText= ; bounds=[0,0][402,874]; enabled=true",0',
    '2,2,"text=someone@example.com; bounds=[20,300][382,352]",1',
    '3,2,"text=SIGN IN; bounds=[20,400][382,450]",1',
    '4,3,"text=offscreen; bounds=[1200,300][1580,1310]",1',
  ].join("\n");
  assert.deepEqual(secretBoxes(csv, ["someone@example.com"]), { root: [402, 874], boxes: [[20, 300, 382, 352]] });
  assert.deepEqual(secretBoxes(csv, []).boxes, []);
});

test("attachments go after the harness's --, before the message", () => {
  const agents = {
    schema: "rn2native-agents/1" as const,
    harness: { command: ["pi", "--model", "{model}", "--print", "--", "/skill:{name} {prompt}"] },
    tools: { "read-only": "read,grep,find,ls" },
    roles: { vision: { model: "openrouter/google/gemini-3.5-flash", tools: "read-only" } },
    skills: { "port-vision": "vision" },
  };
  const { command } = resolve(agents, "port-vision", undefined, "compare", undefined, ["/a/reference.png", "/a/candidate.png"]);
  assert.deepEqual(command, ["pi", "--model", "openrouter/google/gemini-3.5-flash", "--print", "--", "@/a/reference.png", "@/a/candidate.png", "/skill:port-vision compare"]);
});

test("routes compare as the journey projects them: RN's navigation tree and native's screen name match", () => {
  const dir = (state: unknown) => {
    const d = mkdtempSync(join(tmpdir(), "port-visual-"));
    writeFileSync(join(d, "state.json"), JSON.stringify(state));
    return d;
  };
  const rn = dir({ route: { current: "timelineIndex", path: ["bottomStack", "todayStack", "timelineIndex"], tree: [] } });
  const native = dir({ schema: "rn2native-parity-state/1", route: "timelineIndex" });
  assert.deepEqual(route(rn), route(native));
  assert.notDeepEqual(route(rn), route(dir({ schema: "rn2native-parity-state/1", route: "menuIndex" })));
});

test("a verdict's cache key changes with the pixels, the prompt or the model, and is empty without a signature", () => {
  const key = verdictKey(["a", "b"], "prompt", "model");
  assert.equal(key, verdictKey(["a", "b"], "prompt", "model"));
  assert.notEqual(key, verdictKey(["a", "c"], "prompt", "model"));
  assert.notEqual(key, verdictKey(["a", "b"], "other", "model"));
  assert.notEqual(key, verdictKey(["a", "b"], "prompt", "other"));
  assert.equal(verdictKey(["a", ""], "prompt", "model"), "");
});

test("screens of different sizes aren't compared: the layout itself differs between screen sizes", () => {
  assert.equal(deviceMismatch([1320, 2868], [1320, 2868]), null);
  // An iPhone 18 Pro against the 18 Pro Max reference: nearly the same aspect, another layout.
  assert.match(deviceMismatch([1320, 2868], [1206, 2622]) ?? "", /1206x2622.*1320x2868/);
});
