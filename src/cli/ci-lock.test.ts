import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDir, withLock } from "./ci.ts";
import { Stop } from "./result.ts";

test("rn2native ci's lock: held for the body, refused while another live process holds it, taken over from a dead one", () => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-ci-lock-"));
  try {
    spawnSync("git", ["init", "-q", root]);
    const lock = join(recordDir(root), "lock");
    assert.equal(withLock(root, () => existsSync(lock)), true);
    assert.equal(existsSync(lock), false);

    // This test's parent process is alive and isn't this one.
    mkdirSync(recordDir(root), { recursive: true });
    writeFileSync(lock, String(process.ppid));
    assert.throws(
      () => withLock(root, () => assert.fail("ran under another process's lock")),
      (error) => error instanceof Stop && error.failure.id === "ci-busy",
    );
    assert.equal(existsSync(lock), true);

    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, String(dead));
    assert.equal(withLock(root, () => "ran"), "ran");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
