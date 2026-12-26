// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { commitPaths } from "./plan.ts";
import { lockDir, withRepoLock } from "./repolock.ts";

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-repolock-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  writeFileSync(join(root, "README"), "x\n");
  git("add", "README");
  git("commit", "-qm", "init");
  return { root, git };
};

test("the repo lock is released after its body, also when the body throws", () => {
  const { root } = repo();
  assert.equal(withRepoLock(root, () => 1), 1);
  assert.throws(() => withRepoLock(root, () => { throw new Error("boom"); }));
  assert.ok(!existsSync(lockDir(root)));
  assert.equal(withRepoLock(root, () => 2), 2);
});

test("the repo lock is re-entrant: a commit inside it doesn't wait on itself", () => {
  const { root, git } = repo();
  const commit = withRepoLock(root, () => {
    writeFileSync(join(root, "plans.lock"), "locked\n");
    return withRepoLock(root, () => commitPaths(root, ["plans.lock"], "lock", "Port-Test: lock"));
  });
  assert.ok(commit);
  assert.equal(git("status", "--porcelain").trim(), "");
  assert.ok(!existsSync(lockDir(root)), "the outer call releases it");
});

test("a reader under the lock never sees a protected file written but not yet committed (#342)", async () => {
  const { root, git } = repo();
  const plan = fileURLToPath(new URL("./plan.ts", import.meta.url));
  const repolock = fileURLToPath(new URL("./repolock.ts", import.meta.url));
  // The other lane: writes the lock file, then commits it a second later, all under the repo lock.
  const writer = spawn(
    "node",
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--input-type=module",
      "-e",
      `const { commitPaths } = await import(${JSON.stringify(plan)}); const { withRepoLock } = await import(${JSON.stringify(repolock)}); const { writeFileSync } = await import("node:fs"); withRepoLock(${JSON.stringify(root)}, () => { writeFileSync(${JSON.stringify(root)} + "/plans.lock", "tests\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); commitPaths(${JSON.stringify(root)}, ["plans.lock"], "tests", "Port-Test: tests"); });`,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise((resolve) => writer.on("exit", resolve));
  // Wait for the writer to hold the lock, then read the checkout as the integrity gate does.
  const until = Date.now() + 30_000;
  while (!existsSync(lockDir(root)) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(lockDir(root)), "the writer took the lock");
  const status = withRepoLock(root, () => git("status", "--porcelain").trim());
  assert.equal(status, "", "the read waited for the commit");
  assert.equal(await exited, 0);
});

test("a lock left by a process that's gone is taken over", () => {
  const { root } = repo();
  const dir = lockDir(root);
  mkdirSync(dir);
  writeFileSync(join(dir, "pid"), "999999");
  assert.equal(withRepoLock(root, () => "taken"), "taken");
});

test("a commit holds only its own paths, not what another lane staged", () => {
  const { root, git } = repo();
  writeFileSync(join(root, "other.txt"), "staged by the other lane\n");
  git("add", "other.txt");
  writeFileSync(join(root, "mine.txt"), "mine\n");
  assert.ok(commitPaths(root, ["mine.txt"], "mine", "Port-Test: mine"));
  assert.equal(git("show", "--name-only", "--format=", "HEAD").trim(), "mine.txt");
  assert.equal(git("diff", "--cached", "--name-only").trim(), "other.txt", "the other lane's staging is left as it was");
  assert.equal(commitPaths(root, ["mine.txt"], "again", "Port-Test: again"), null, "nothing changed: no commit");
});

test("two processes committing at once never mix their files", () => {
  const { root, git } = repo();
  const plan = fileURLToPath(new URL("./plan.ts", import.meta.url));
  const lane = (name: string) =>
    `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e 'const { commitPaths } = await import(${JSON.stringify(plan)}); const { writeFileSync } = await import("node:fs"); for (let i = 0; i < 8; i++) { const f = "${name}-" + i + ".txt"; writeFileSync(${JSON.stringify(root)} + "/" + f, String(i)); commitPaths(${JSON.stringify(root)}, [f], "${name} " + i, "Port-Test: ${name}"); }'`;
  const both = spawnSync("sh", ["-c", `${lane("ios")} & ${lane("android")} & wait`], { encoding: "utf8", timeout: 120_000 });
  assert.equal(both.status, 0, both.stderr);
  const commits = git("log", "--format=%H", "HEAD~16..HEAD").trim().split("\n");
  assert.equal(commits.length, 16);
  for (const sha of commits) {
    const files = git("show", "--name-only", "--format=", sha).trim().split("\n");
    assert.equal(files.length, 1, `commit ${sha} holds ${files.join(", ")}`);
    const subject = git("show", "-s", "--format=%s", sha).trim();
    assert.ok(files[0].startsWith(subject.split(" ")[0]), `${subject} holds ${files[0]}`);
  }
});
