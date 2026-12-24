import assert from "node:assert/strict";
import { test } from "node:test";

import { bandsOf, overlaps, summarize } from "./harness.ts";

test("bands are runs of strong rows, joined across short gaps, at least the minimum tall", () => {
  const profile = new Array(100).fill(0);
  for (let y = 10; y < 30; y++) profile[y] = 20;
  for (let y = 33; y < 40; y++) profile[y] = 20; // a 3-row gap joins it to the band above
  for (let y = 60; y < 65; y++) profile[y] = 20; // too short
  for (let y = 80; y < 95; y++) profile[y] = 20;
  assert.deepEqual(bandsOf(profile, 4, 6, 12), [
    { y1: 10, y2: 39 },
    { y1: 80, y2: 94 },
  ]);
});

test("boxes overlap only when they share area", () => {
  assert.equal(overlaps([0, 0.1, 1, 0.2], [0.2, 0.15, 0.8, 0.3]), true);
  assert.equal(overlaps([0, 0.1, 1, 0.2], [0, 0.2, 1, 0.3]), false);
});

test("the summary counts runs, catches and locations per mutation; skipped runs aren't runs", () => {
  const row = (mutation: string, caught: boolean | null, located: boolean | null, skipped?: string) =>
    ({ screen: "s", mutation, repeat: 1, status: "", caught, located, region: null, dir: "", ...(skipped ? { skipped } : {}) }) as never;
  const summary = summarize([row("shrink", true, true), row("shrink", false, false), row("none", true, null), row("swap", null, null, "fewer than two text bands")]);
  assert.deepEqual([summary.shrink.runs, summary.shrink.caught, summary.shrink.located], [2, 1, 1]);
  assert.deepEqual([summary.none.runs, summary.none.caught], [1, 1]);
  assert.deepEqual([summary.swap.runs, summary.swap.skipped], [0, 1]);
});
