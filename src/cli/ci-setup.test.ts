// node --test "src/cli/ci-setup.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

import { WORKFLOW, applyCiMode, ciMode, workflowYaml } from "./ci-setup.ts";
import { checksSection } from "./pr.ts";

const project = (ci?: string) => {
  const root = mkdtempSync(join(tmpdir(), "ci-setup-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, ".rn2native"));
  writeFileSync(join(root, ".rn2native/config.json"), JSON.stringify(ci ? { ci } : {}));
  mkdirSync(join(root, "shared/config"), { recursive: true });
  writeFileSync(join(root, "shared/config/production.json"), JSON.stringify({ injected: ["maps_key"] }));
  return root;
};
const hooksPath = (root: string) => {
  try {
    return execFileSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

test("the mode comes from the config, local when unset or unknown", () => {
  assert.equal(ciMode(project()), "local");
  assert.equal(ciMode(project("github")), "github");
  assert.equal(ciMode(project("nightly")), "local");
});

test("local: the pre-push hook and the PR template, no workflow", () => {
  const root = project();
  const applied = applyCiMode(root, "local", false);
  assert.deepEqual(applied.written.sort(), [".githooks/pre-push", ".github/pull_request_template.md"]);
  assert.ok(statSync(join(root, ".githooks/pre-push")).mode & 0o100, "the hook is executable");
  assert.equal(hooksPath(root), ".githooks");
  assert.ok(!existsSync(join(root, WORKFLOW)));
  assert.deepEqual(applyCiMode(root, "local", false).written, [], "running it again changes nothing");
});

test("github: the workflow instead of the hook; both: the two; back to local takes the workflow away", () => {
  const root = project();
  applyCiMode(root, "local", false);
  applyCiMode(root, "github", false);
  assert.equal(hooksPath(root), "", "the hook no longer runs");
  const workflow = parse(readFileSync(join(root, WORKFLOW), "utf8"));
  assert.deepEqual(Object.keys(workflow.on), ["pull_request", "workflow_dispatch"]);
  assert.deepEqual(workflow.jobs.checks.env, { APP_MAPS_KEY: "${{ secrets.APP_MAPS_KEY }}" }, "the injected values, by their build names");

  applyCiMode(root, "both", false);
  assert.equal(hooksPath(root), ".githooks");
  assert.ok(existsSync(join(root, WORKFLOW)));

  assert.deepEqual(applyCiMode(root, "local", false).removed, [WORKFLOW]);
  assert.ok(!existsSync(join(root, WORKFLOW)));
});

test("a workflow the project wrote itself is never removed", () => {
  const root = project();
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, WORKFLOW), "name: ours\n");
  assert.deepEqual(applyCiMode(root, "local", false).removed, []);
  assert.equal(readFileSync(join(root, WORKFLOW), "utf8"), "name: ours\n");
});

test("--dry-run writes nothing", () => {
  const root = project();
  const applied = applyCiMode(root, "both", true);
  assert.ok(applied.written.includes(WORKFLOW));
  assert.ok(!existsSync(join(root, WORKFLOW)) && !existsSync(join(root, ".githooks")));
  assert.equal(hooksPath(root), "");
});

test("the workflow runs the pr tier of the published version against the PR's base", () => {
  const yaml = workflowYaml({ version: "1.2.3", secrets: [] });
  const steps = parse(yaml).jobs.checks.steps;
  assert.match(steps.at(-1).run, /^npx --yes rn2native@1\.2\.3 ci --tier pr --base origin\//);
  assert.equal(steps[0].with["fetch-depth"], 0, "the base is in the clone, for the changed paths");
  assert.ok(!steps.some((s: { name?: string }) => s.name === "Secrets for the iOS build"), "no secrets step without injected values");
  const withSecrets = parse(workflowYaml({ version: "1.2.3", secrets: ["APP_URL"] })).jobs.checks.steps;
  assert.match(withSecrets.find((s: { name?: string }) => s.name === "Secrets for the iOS build").run, /ios\/Config\/Secrets\.xcconfig/);
});

test("the xcconfig step escapes a / the way rn2native config secrets does", () => {
  const step = parse(workflowYaml({ version: "1.0.0", secrets: ["APP_URL"] })).jobs.checks.steps.find((s: { name?: string }) => s.name === "Secrets for the iOS build").run;
  const root = mkdtempSync(join(tmpdir(), "ci-xcconfig-"));
  execFileSync("bash", ["-c", step], { cwd: root, env: { ...process.env, APP_URL: "https://api.example.com/v1" } });
  assert.equal(readFileSync(join(root, "ios/Config/Secrets.xcconfig"), "utf8"), "APP_URL = https:$()/$()/api.example.com$()/v1\n");
});

test("a PR's checks: the local checklist, or the workflow when only GitHub runs them", () => {
  assert.match(checksSection(project("github"), "0".repeat(40)), /GitHub Actions runs `rn2native ci --tier pr`/);
});
