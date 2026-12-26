import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pinReference } from "./init.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "rn2native-pin-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  return dir;
};

test("init pins the RN app's commit at reference/rn: a staged submodule entry, nothing cloned", () => {
  const rn = repo();
  writeFileSync(join(rn, "package.json"), "{}");
  git(rn, "add", ".");
  git(rn, "commit", "-q", "-m", "app");
  git(rn, "remote", "add", "origin", "https://example.com/tasks-app.git");
  const native = repo();
  const commit = git(rn, "rev-parse", "HEAD");
  assert.deepEqual(pinReference(native, rn), { path: "reference/rn", commit, url: "https://example.com/tasks-app.git" });
  assert.match(git(native, "ls-files", "--stage", "--", "reference/rn"), new RegExp(`^160000 ${commit} 0\\treference/rn$`));
  assert.match(readFileSync(join(native, ".gitmodules"), "utf8"), /url = https:\/\/example\.com\/tasks-app\.git/);
  // `git add -A` keeps it: the folder is there, empty, as for any submodule not checked out.
  git(native, "add", "-A");
  assert.match(git(native, "ls-files", "--stage", "--", "reference/rn"), /^160000 /);
  // A project that pins one already keeps it.
  assert.equal(pinReference(native, rn), null);
});

test("no pin without an origin remote: the reason is reported", () => {
  const rn = repo();
  writeFileSync(join(rn, "package.json"), "{}");
  git(rn, "add", ".");
  git(rn, "commit", "-q", "-m", "app");
  const result = pinReference(repo(), rn);
  assert.ok(result && "skipped" in result && /origin remote/.test(result.skipped));
});
