// Project hooks: the steps only the project knows how to do, as executables in
// .rn2native/hooks/<name> (docs/hooks.md). rn2native writes the hook's input as JSON to its stdin and
// reads JSON from its stdout. Every hook is optional: runHook returns null when the project has none.

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "./home.ts";

export const HOOKS = ["prepare-fixture", "sanitize", "rn-state", "rn-persisted", "sign-in"] as const;
export type HookName = (typeof HOOKS)[number];

export class HookFailed extends Error {
  readonly hook: HookName;
  constructor(hook: HookName, message: string) {
    super(`.rn2native/hooks/${hook}: ${message}`);
    this.hook = hook;
  }
}

export const hookPath = (name: HookName, root = ROOT) => join(root, ".rn2native/hooks", name);

/** Runs hook `name` with `input`; its parsed output, or null when the project has no such hook. */
export const runHook = <T>(name: HookName, input: unknown, options: { root?: string; timeoutMinutes?: number; env?: NodeJS.ProcessEnv } = {}): T | null => {
  const path = hookPath(name, options.root);
  if (!existsSync(path)) return null;
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new HookFailed(name, "isn't executable (chmod +x)");
  }
  const step = spawnSync(path, [], {
    cwd: options.root ?? ROOT,
    env: options.env ?? process.env,
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: (options.timeoutMinutes ?? 5) * 60_000,
  });
  if (step.error) throw new HookFailed(name, step.error.message);
  // The hook's stderr may hold what it was given; only its last line is shown.
  const last = (step.stderr ?? "").trim().split("\n").slice(-1)[0] ?? "";
  if (step.status !== 0) throw new HookFailed(name, `exited ${step.status ?? step.signal}${last ? `: ${last.slice(0, 300)}` : ""}`);
  try {
    return JSON.parse(step.stdout) as T;
  } catch {
    throw new HookFailed(name, "didn't print JSON on stdout");
  }
};
