// rn2native app sign-in (tooling-contract.md §2): signs the test account in on a device without the
// app's sign-in screens, which the native app doesn't have until they're ported.
//
// How an app signs in is the project's: its `sign-in` hook (docs/hooks.md) authenticates the account
// and returns the storage the RN app's own sign-in leaves behind (a session token, the user, ...).
// rn2native seeds that into the device's RN storage, merged over what's there, so the device's other
// data is kept. On its next launch the native app's importer takes that session, as it takes an RN
// user's on upgrade; an RN build reads it as its own.
//
// The hook gets the account (MAESTRO_* from the environment or .env) on stdin, never in arguments.
// What it returns is written to the device and nowhere else; its `secrets` are redacted from every
// message.

import { existsSync, readFileSync } from "node:fs";

import { accountEnv, accountSecrets, redact } from "./account.ts";
import { checkLock, installedVersion, platformOf } from "./device.ts";
import { dumpStorage } from "../storage/index.ts";
import { hookPath, runHook } from "../hooks.ts";
import { seedDevice } from "../parity/seed.ts";
import { sandboxFor } from "../storage/sandbox.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { parseArgs } from "./util.ts";

/** What rn2native gives the sign-in hook on stdin. */
export type SignInInput = {
  device: { id: string; platform: "ios" | "android" };
  /** The account's MAESTRO_* values. */
  account: Record<string, string>;
  /** The installed build's version, when known: apps that drop storage another version wrote need it. */
  app_version: string | null;
  /** `--backup empty`: the run mocks a server that holds no saved data for the account. */
  backup: "empty" | null;
  /** The fixture the run seeds (`--progress`): what the device holds when the app starts. */
  progress: unknown;
  /** The device's RN storage now (rn2native-storage/1), or null when it can't be read. */
  storage: unknown;
};

/** What the sign-in hook prints: the storage to seed, or why it couldn't sign in. */
export type SignInOutput = {
  /** A fixture (rn2native-storage/1, or a legacy-state fixture), merged over the device's storage. */
  seed?: unknown;
  /** Values to redact from every message: tokens the hook obtained. */
  secrets?: string[];
  /** Reported in the result's data (e.g. a user id); never secrets. */
  data?: Record<string, unknown>;
  /** FAIL: the server refused the account. INFRA: the server couldn't be reached. */
  failure?: { status: "FAIL" | "INFRA"; id?: string; message: string };
};

const NO_HOOK = () => new Stop("BLOCKED", { id: "no-sign-in-hook", message: "the project has no .rn2native/hooks/sign-in (docs/hooks.md)" });

/** The hook's answer checked: the seed, or the Stop its failure is. */
export const signInOutcome = (output: SignInOutput | null, secrets: string[]): { seed: object; data: Record<string, unknown> } => {
  if (!output) throw NO_HOOK();
  const all = [...secrets, ...(output.secrets ?? [])];
  if (output.failure) {
    const { status, id, message } = output.failure;
    const fail = status === "FAIL";
    throw new Stop(fail ? "FAIL" : "INFRA", { id: id ?? (fail ? "sign-in-rejected" : "sign-in-failed"), message: redact(String(message), all) });
  }
  if (!output.seed || typeof output.seed !== "object") throw new Stop("INFRA", { id: "sign-in-failed", message: "the sign-in hook printed no seed" });
  return { seed: output.seed, data: output.data ?? {} };
};

export const signIn = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device", "backup", "progress"]);
  if (!options.device || (options.backup !== undefined && options.backup !== "empty"))
    throw new UsageError("rn2native app sign-in --device <id> [--backup empty] [--progress <fixture.json>]");
  const id = options.device;
  if (!existsSync(hookPath("sign-in"))) throw NO_HOOK();
  checkLock(id);
  const sandbox = sandboxFor(id);
  let storage: unknown = null;
  try {
    storage = dumpStorage(sandbox);
  } catch {}
  const input: SignInInput = {
    device: { id, platform: platformOf(id) },
    account: accountEnv(),
    app_version: installedVersion(id),
    backup: options.backup === "empty" ? "empty" : null,
    progress: options.progress ? JSON.parse(readFileSync(options.progress, "utf8")) : null,
    storage,
  };
  const secrets = accountSecrets();
  let output: SignInOutput | null;
  try {
    output = runHook<SignInOutput>("sign-in", input, { timeoutMinutes: 2 });
  } catch (error) {
    throw new Stop("INFRA", { id: "sign-in-failed", message: redact((error as Error).message, secrets) });
  }
  const { seed, data } = signInOutcome(output, secrets);
  try {
    seedDevice(sandbox, seed, { merge: true, control: {} });
  } catch (error) {
    throw new Stop("INFRA", { id: "seed-failed", message: `seeding the session failed: ${redact((error as Error).message, [...secrets, ...(output?.secrets ?? [])])}` });
  }
  return result("app sign-in", "PASS", [], { device: id, ...data });
};
