// plans/<feature>.lock: the checked plan's hash and each scope's locked test files (rn2native-lock/1).
// Protected: only rn2native writes it; `rn2native tests relock` is human-only.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `review`: the test review's rounds and the findings accepted after the last one (#39). */
export type TestLock = {
  files: Record<string, string>;
  tests: string[];
  flow: string | null;
  locked_at: string;
  review?: { rounds: number; findings: Array<{ severity: string; rule: string | null; problem: string; locations: string[] }> };
  /** The owner's changes to the locked files (`rn2native tests relock`). */
  relocks?: Array<{ at: string; reason: string; files: string[]; added?: string[]; removed?: string[] }>;
};
export type Lock = { schema: "rn2native-lock/1"; feature: string; plan: { sha256: string; checked_at: string } | null; tests: Record<string, TestLock> };

export const sha256 = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
export const fileHash = (path: string) => sha256(readFileSync(path));

export const lockPath = (feature: string) => `plans/${feature}.lock`;
export const planPath = (feature: string) => `plans/${feature}.md`;

export const readLock = (root: string, feature: string): Lock => {
  const path = join(root, lockPath(feature));
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { schema: "rn2native-lock/1", feature, plan: null, tests: {} };
};

export const writeLock = (root: string, lock: Lock) => writeFileSync(join(root, lockPath(lock.feature)), `${JSON.stringify(lock, null, 2)}\n`);

/** The plan was checked and hasn't changed since. */
export const planChecked = (root: string, feature: string) => {
  const lock = readLock(root, feature);
  const path = join(root, planPath(feature));
  return !!lock.plan && existsSync(path) && fileHash(path) === lock.plan.sha256;
};

export const scopeKey = (checkpoint: string, platform: string) => `${checkpoint}/${platform}`;
