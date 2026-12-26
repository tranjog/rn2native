import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_AGENT_EXCLUDES, agentExcludes, agentExcludesFile } from "./worktree.ts";

test("a worktree's reference export is made again when the pin moves", async () => {
  const { execFileSync } = await import("node:child_process");
  const { EXPORT_MARK, refreshReference } = await import("./worktree.ts");
  const { withoutRepoVars } = await import("./util.ts");
  const env = withoutRepoVars(process.env);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", env });
  const rn = mkdtempSync(join(tmpdir(), "rn2native-rn-"));
  git(rn, "init", "-q", "-b", "main");
  mkdirSync(join(rn, "bin"));
  writeFileSync(join(rn, "bin/e2e"), "old\n");
  git(rn, "add", "-A");
  git(rn, "commit", "-q", "-m", "old");
  const main = mkdtempSync(join(tmpdir(), "rn2native-main-"));
  git(main, "init", "-q", "-b", "main");
  mkdirSync(join(main, ".rn2native"));
  writeFileSync(join(main, ".rn2native/agent-excludes"), "# none\nsecret.txt\n");
  git(main, "submodule", "add", "-q", rn, "reference/rn");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "pin old");
  const worktree = mkdtempSync(join(tmpdir(), "rn2native-wt-"));
  assert.equal(refreshReference(main, worktree), true, "no export yet: made");
  assert.equal(readFileSync(join(worktree, "reference/rn/bin/e2e"), "utf8"), "old\n");
  assert.equal(refreshReference(main, worktree), false, "same pin: left as is");

  writeFileSync(join(rn, "bin/e2e"), "new\n");
  writeFileSync(join(rn, "secret.txt"), "x\n");
  git(rn, "add", "-A");
  git(rn, "commit", "-q", "-m", "new");
  git(join(main, "reference/rn"), "pull", "-q", "origin", "main");
  git(main, "commit", "-q", "-am", "pin new");
  assert.equal(refreshReference(main, worktree), true, "pin moved: made again");
  assert.equal(readFileSync(join(worktree, "reference/rn/bin/e2e"), "utf8"), "new\n");
  assert.ok(!existsSync(join(worktree, "reference/rn/secret.txt")), "excludes still apply");
  const pinned = git(main, "ls-tree", "HEAD", "reference/rn").split(/\s+/)[2];
  assert.equal(readFileSync(join(worktree, "reference/rn", EXPORT_MARK), "utf8").trim(), pinned);
  assert.throws(() => writeFileSync(join(worktree, "reference/rn/bin/e2e"), "y"), "still read-only");
});

test("a feature name without its area resolves to the one feature that has it", async () => {
  const { featureName } = await import("./manifest.ts");
  const feature = (id: string) => ({ feature: id, rn_sources: [], risk: "low", states: [], bug_parity: [], status: {} });
  const manifest = {
    schema: "x",
    reference: "x",
    flows: [],
    retired: [],
    features: ["plan.day", "plan.day-celebration", "orders.order-celebration", "menu.index", "profile.index"].map(feature),
  };
  assert.equal(featureName(manifest, "day-celebration"), "plan.day-celebration", "one <area>.day-celebration");
  assert.equal(featureName(manifest, "plan.day-celebration"), "plan.day-celebration", "a full name is kept");
  assert.equal(featureName(manifest, "index"), "index", "two areas have index: left for the command to refuse");
  assert.equal(featureName(manifest, "nothing"), "nothing", "no match: left as typed");
});

test("agents never receive env files or signing keys: the defaults, when the project lists no excludes", () => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-excludes-"));
  assert.deepEqual(agentExcludes(root), DEFAULT_AGENT_EXCLUDES);
  mkdirSync(join(root, ".rn2native"));
  writeFileSync(join(root, ".rn2native/agent-excludes"), agentExcludesFile(["app/src/config/values.json"]));
  assert.deepEqual(agentExcludes(root), [...DEFAULT_AGENT_EXCLUDES, "app/src/config/values.json"]);
});
