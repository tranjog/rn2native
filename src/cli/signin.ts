// rn2native app sign-in (TOOLING_CONTRACT §2): signs the Maestro test account in on a device without the
// app's sign-in screens, which the native app doesn't have until they're ported.
//
// The host authenticates against Craft with the account from accountEnv(), then seeds the session
// into the device's RN storage the way RN's login screen leaves it (user_token, refresh_token,
// user_email and root.user), plus the installed build's lastVersionKey as any launch leaves it: RN
// drops root when that key is missing or differs (setup-root-store.ts), as after cleared app data.
// On its next launch the native app's importer takes that session, as it takes an RN user's on
// upgrade; an RN build reads it as its own. The device's progress is kept.
// On a device with no stored progress, RN's login restores the account's Craft backup
// (`viewer.progressBackup`) and takes the shown guides from it; so does this. With `--backup empty`
// (a parity run's mock: the server holds no backup), it is RN's login on a fresh device for an account
// with no backup: no stored progress is read, nothing is restored and no guide counts as seen.
//
// The tokens and password stay in memory and in a mode-600 temporary fixture that is deleted when
// seeding ends; nothing printed or saved holds them.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { accountEnv, accountSecrets, redact } from "./account.ts";
import { checkLock, deviceDir, installedVersion, platformOf, rel, toolId } from "./device.ts";
import { withScratchTmp } from "./maestro.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, type Run, parseArgs, run, stamp, writeArtifact } from "./util.ts";

const RN = "reference/rn";

/** Craft's `authenticate` payload (shared/graphql/operations/Authenticate.graphql). */
export type Authenticated = {
  jwt: string;
  jwtExpiresAt: number | null;
  refreshToken: string;
  user: Record<string, unknown> & { id: string; email: string };
};

/** The guides the user has seen, from their stored progress (RN's loadUserShownGuide). */
export type ShownGuides = { shownAppGuide: boolean; shownExerciseGuide: boolean };

/**
 * The storage RN's login screen writes (app/screens/auth-screens/login/login-screen.tsx), as an
 * rn2native-legacy-state/1 fixture for `bin/seed-legacy-fixture --merge`.
 */
export const sessionFixture = (auth: Authenticated, guides: ShownGuides, restored?: string, appVersion?: string | null) => {
  const u = auth.user;
  const flag = (key: string) => (u[key] as boolean | null | undefined) ?? false;
  const user = {
    id: Number(u.id),
    firstName: u.firstName,
    lastName: u.lastName,
    accessLevel: u.userAccessLevel,
    phone: (u.userPhone as string | null | undefined) ?? "",
    email: u.email,
    anatomicModel: u.anatomicModel,
    measurementSystem: u.measurementSystem,
    usePicturesForMarketing: u.usePicturesForMarketing,
    receiveMarketingEmails: u.receiveMarketingEmails,
    shownAssessmentGuide: false,
    shownExerciseGuide: guides.shownExerciseGuide,
    shownAppGuide: guides.shownAppGuide,
    videoMode: "adaptive",
    reminders: {
      time: (u.reminderTime as string | null | undefined) ?? "",
      monday: flag("reminderMonday"),
      tuesday: flag("reminderTuesday"),
      wednesday: flag("reminderWednesday"),
      thursday: flag("reminderThursday"),
      friday: flag("reminderFriday"),
      saturday: flag("reminderSaturday"),
      sunday: flag("reminderSunday"),
    },
    jwtExpiresAt: auth.jwtExpiresAt ?? 0,
  };
  const text = (value: string) => ({ type: "string", value });
  return {
    format: "rn2native-legacy-state/1",
    name: "mm-app-sign-in",
    description: "The test account's session from rn2native app sign-in (temporary; never committed).",
    mmkv: {
      user_token: text(`JWT ${auth.jwt}`),
      refresh_token: text(auth.refreshToken),
      user_email: text(u.email),
      root: text(JSON.stringify({ user })),
      // RN keeps root only when lastVersionKey is the running app's version (setup-root-store.ts);
      // on a device whose app data was cleared there's none, and the launch would wipe the session.
      ...(appVersion ? { lastVersionKey: text(appVersion) } : {}),
      // The Craft backup RN's login restores when the device has no progress.
      ...(restored ? { [`user_progress_${user.id}`]: text(restored) } : {}),
    },
  };
};

/** The shown guides in a stored progress document; RN treats a missing or broken one as none shown. */
export const shownGuides = (progress: string | undefined): ShownGuides => {
  try {
    const user = JSON.parse(progress ?? "")?.user ?? {};
    return { shownAppGuide: user.shownAppGuide === true, shownExerciseGuide: user.shownExerciseGuide === true };
  } catch {
    return { shownAppGuide: false, shownExerciseGuide: false };
  }
};

/**
 * The backup RN's login restores (UserProgress.restoreProgress): a JSON document with `user` and a
 * `manualProgress` array; anything else isn't restored.
 */
export const restorableBackup = (backup: unknown): string | undefined => {
  if (typeof backup !== "string" || !backup.length) return undefined;
  try {
    const parsed = JSON.parse(backup);
    return parsed?.user && Array.isArray(parsed.manualProgress) ? backup : undefined;
  } catch {
    return undefined;
  }
};

// Runs in a child node process so the password and tokens reach it on stdin, never in arguments.
const GRAPHQL = `
let input = "";
process.stdin.on("data", (c) => (input += c)).on("end", async () => {
  const { endpoint, operationName, query, variables, authorization } = JSON.parse(input);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ operationName, query, variables }),
      signal: AbortSignal.timeout(30000),
    });
    const body = await response.json().catch(() => null);
    process.stdout.write(JSON.stringify({ status: response.status, body }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ failure: String(error?.cause?.code ?? error?.name ?? error) }));
  }
});
`;

type Answer<D> = { status?: number; body?: { data?: D; errors?: Array<{ message?: string }> }; failure?: string };

/** One Craft operation from shared/graphql/operations, or null when its output isn't JSON. */
const graphql = <D>(operationName: string, variables: Record<string, unknown>, authorization?: string): { answer: Answer<D> | null; step: Run } => {
  const config = JSON.parse(readFileSync(join(ROOT, "shared/config/production.json"), "utf8"));
  const endpoint = config.values?.graphql_endpoint;
  if (typeof endpoint !== "string") throw new Stop("INFRA", { id: "sign-in-failed", message: "shared/config/production.json has no graphql_endpoint" });
  const query = readFileSync(join(ROOT, `shared/graphql/operations/${operationName}.graphql`), "utf8");
  const step: Run = run(process.execPath, ["--input-type=module", "-e", GRAPHQL], { input: JSON.stringify({ endpoint, operationName, query, variables, authorization }), timeoutMinutes: 1 });
  try {
    return { answer: JSON.parse(step.stdout), step };
  } catch {
    return { answer: null, step };
  }
};

const authenticate = (email: string, password: string): Authenticated => {
  const { answer, step } = graphql<{ authenticate?: Authenticated | null }>("Authenticate", { email, password });
  if (!answer) {
    throw new Stop("INFRA", { id: "sign-in-failed", message: `couldn't reach Craft: ${redact(step.stderr.trim().split("\n").slice(-1)[0] ?? "", accountSecrets())}` });
  }
  if (answer.failure) throw new Stop("INFRA", { id: "sign-in-failed", message: `couldn't reach Craft: ${answer.failure}` });
  const auth = answer.body?.data?.authenticate;
  if (!auth?.jwt || !auth.user?.id) {
    const reason = answer.body?.errors?.map((e) => e.message).join("; ") || `HTTP ${answer.status}`;
    // Craft's own wording, e.g. "We couldn't log you in with the provided details".
    throw new Stop("FAIL", { id: "sign-in-rejected", message: `Craft refused the test account: ${redact(reason, accountSecrets())}` });
  }
  return auth;
};

/**
 * What RN's login starts from: the device's stored progress first; without it, the Craft backup,
 * restored. With no backup (`--backup empty`) the login is a fresh device's: neither is read.
 */
export const loginProgress = (
  read: { stored: () => string | undefined; backup: () => string | undefined },
  noBackup: boolean,
): { guides: ShownGuides; restored?: string } => {
  if (noBackup) return { guides: shownGuides(undefined) };
  const stored = read.stored();
  const restored = stored === undefined ? read.backup() : undefined;
  return { guides: shownGuides(stored ?? restored), ...(restored !== undefined ? { restored } : {}) };
};

/** The account's Craft backup as RN's login reads it (`RestoreProgress`), or undefined when there's none or the request fails. */
const progressBackup = (jwt: string): string | undefined =>
  restorableBackup(graphql<{ viewer?: { progressBackup?: unknown } | null }>("Viewer", {}, `JWT ${jwt}`).answer?.body?.data?.viewer?.progressBackup);

/** The user's stored progress on the device, via RN's dump tool (which replaces the session's secrets). */
/**
 * The user's stored progress in an mm-legacy-state fixture: null when the fixture doesn't hold it,
 * undefined when it holds it empty (RN's missing file), else the document.
 */
export const fixtureProgress = (fixture: { mmkv?: Record<string, { value?: unknown }> }, userId: number): string | undefined | null => {
  const entry = fixture.mmkv?.[`user_progress_${userId}`];
  if (!entry) return null;
  return typeof entry.value === "string" && entry.value.length > 0 ? entry.value : undefined;
};

const deviceProgress = (id: string, userId: number, scratch: string): string | undefined => {
  const dump = withScratchTmp(process.env, (env) =>
    run(join(ROOT, RN, "bin/dump-legacy-fixture"), [scratch, "--name", "device", "--device", `${platformOf(id)}:${toolId(id)}`], { env, timeoutMinutes: 2 }),
  );
  if (dump.status !== 0) return undefined;
  try {
    return JSON.parse(readFileSync(join(scratch, "device.json"), "utf8")).mmkv?.[`user_progress_${userId}`]?.value;
  } catch {
    return undefined;
  }
};

export const signIn = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device", "backup", "progress"]);
  if (!options.device || (options.backup !== undefined && options.backup !== "empty"))
    throw new UsageError("rn2native app sign-in --device <id> [--backup empty] [--progress <fixture.json>]");
  const id = options.device;
  checkLock(id);
  const env = accountEnv();
  const email = env.MAESTRO_TEST_EMAIL;
  const password = env.MAESTRO_TEST_PASSWORD;
  if (!email || !password)
    throw new Stop("BLOCKED", { id: "no-test-account", message: "MAESTRO_TEST_EMAIL and MAESTRO_TEST_PASSWORD aren't set (environment or the main checkout's .env)" });

  const auth = authenticate(email, password);
  const userId = Number(auth.user.id);
  const dir = join(deviceDir(id), `${stamp()}-sign-in`);
  const scratch = mkdtempSync(join(tmpdir(), "mm-sign-in-"));
  let restored: string | undefined;
  try {
    // RN's login (login-screen.tsx): stored progress first; without it, the Craft backup, restored.
    const login = loginProgress(
      {
        // A run's fixture is the progress the device will hold (--progress); without the user's
        // progress in it, the device's own.
        stored: () => {
          const seeded = options.progress ? fixtureProgress(JSON.parse(readFileSync(options.progress, "utf8")), userId) : null;
          return seeded !== null ? seeded : deviceProgress(id, userId, scratch);
        },
        backup: () => progressBackup(auth.jwt),
      },
      options.backup === "empty",
    );
    restored = login.restored;
    const guides = login.guides;
    const fixture = join(scratch, "session.json");
    writeFileSync(fixture, JSON.stringify(sessionFixture(auth, guides, restored, installedVersion(id))), { mode: 0o600 });
    const seed = withScratchTmp(process.env, (env) =>
      run(join(ROOT, RN, "bin/seed-legacy-fixture"), [fixture, "--device", `${platformOf(id)}:${toolId(id)}`, "--merge"], { env, timeoutMinutes: 3 }),
    );
    const secrets = [...accountSecrets(), auth.jwt, auth.refreshToken];
    const log = rel(writeArtifact(join(ROOT, dir, "seed.log"), redact(`${seed.stdout}\n${seed.stderr}`, secrets)));
    if (seed.status !== 0) throw new Stop("INFRA", { id: "seed-failed", message: "seeding the session failed", artifact: log });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return result("app sign-in", "PASS", [], { device: id, user_id: userId, restored_backup: restored !== undefined }, { artifacts: dir });
};
