// rn2native device list|prepare|doctor|release|hierarchy|screenshot|logs (TOOLING_CONTRACT §2).
//
// Devices are named explicitly, never picked: an iOS simulator by UDID, an Android emulator by AVD
// name (or its emulator-<port> serial once booted). A device lock in the main checkout's
// evidence/.rn2native/locks/ keeps two runs off one device; the holder is RN2NATIVE_RUN_ID, or "local".

import { appIds } from "../app.ts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import { accountSecrets, redact } from "./account.ts";
import { withScratchTmp } from "./maestro.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, type Run, config, parseArgs, platformArg, run, stamp, writeArtifact } from "./util.ts";
import { mainRoot } from "./worktree.ts";

export type Platform = "ios" | "android";
export type Device = { platform: Platform; id: string; name: string; available: boolean; booted: boolean; serial?: string };

/** The app's bundle id and application id (.rn2native/config.json "app"). */
export const appId = (platform: Platform): string => appIds()[platform];
/** The first screens the app can show: Today when signed in, else the start or login screen. */
export const ROOT_TEST_IDS = ["TabBar_Today", "Initialise_Screen", "Login_Screen"];

const UDID = /^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/i;
const SERIAL = /^emulator-\d+$/;
const BOOT_MINUTES = 5;
/**
 * A cold boot every time: `-no-snapshot` neither loads nor saves a Quick Boot snapshot. Loading one
 * brings back whatever the AVD held when it was taken (an old app with another signature, its data),
 * so a booted emulator would no longer match what `rn2native` installed.
 *
 * `-gpu host` renders on the Mac's GPU. Started in the background as `rn2native` starts it, the AVD's
 * `hw.gpu.mode=auto` fell back to SwiftShader, the CPU renderer: 97% of frames janky at a 69ms
 * median (2026-12-02), so every animation stepped where RN's runs smooth.
 */
export const EMULATOR_BOOT_ARGS = ["-no-snapshot", "-no-boot-anim", "-gpu", "host"];

export const platformOf = (id: string): Platform => (UDID.test(id) ? "ios" : "android");

/** One name per device for locks and evidence: a running emulator's serial becomes its AVD name. */
export const canonicalId = (id: string) => (SERIAL.test(id) ? avdOf(id) || id : id);
const fileKey = (id: string) => canonicalId(id).replace(/[^\w.-]+/g, "_");

// --- Tools --------------------------------------------------------------------------------

const sdk = () => process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), "Library/Android/sdk");
/** An Android SDK tool from the SDK (the PATH may hold an older copy, as with tools/emulator). */
export const sdkTool = (name: "adb" | "emulator") => {
  const path = name === "adb" ? join(sdk(), "platform-tools/adb") : join(sdk(), "emulator/emulator");
  return existsSync(path) ? path : name;
};
export const adb = (serial: string | null, args: string[], minutes = 2) => run(sdkTool("adb"), serial ? ["-s", serial, ...args] : args, { timeoutMinutes: minutes });
export const simctl = (args: string[], minutes = 2) => run("xcrun", ["simctl", ...args], { timeoutMinutes: minutes });

const infra = (id: string, message: string) => new Stop("INFRA", { id, message });
const failed = (step: Run, what: string) => (step.missing ? `${what}: command not found` : step.timedOut ? `${what} timed out` : `${what}: ${(step.stderr || step.stdout).trim().split("\n").slice(-3).join(" ")}`);

// --- Listing ------------------------------------------------------------------------------

/** `simctl list devices -j` → available iPhone simulators. */
export const parseSimctl = (json: string): Device[] =>
  Object.entries(JSON.parse(json).devices as Record<string, Array<{ udid: string; name: string; state: string; isAvailable: boolean }>>)
    .filter(([runtime]) => runtime.includes("iOS"))
    .flatMap(([runtime, devices]) =>
      devices.map((d) => ({
        platform: "ios" as const,
        id: d.udid,
        name: `${d.name} (iOS ${runtime.match(/iOS-(\d+)-(\d+)/)?.slice(1).join(".") ?? "?"})`,
        available: d.isAvailable,
        booted: d.state === "Booted",
      })),
    );

/** `adb devices` → serials of running emulators. */
export const parseAdbDevices = (output: string): string[] =>
  output
    .split("\n")
    .map((line) => line.match(/^(emulator-\d+)\s+device$/)?.[1])
    .filter((serial): serial is string => !!serial);

const avdOf = (serial: string) => adb(serial, ["emu", "avd", "name"], 0.5).stdout.split("\n")[0].trim();

const listAndroid = (): Device[] => {
  const running = parseAdbDevices(adb(null, ["devices"]).stdout).map((serial) => ({ serial, avd: avdOf(serial) }));
  const avds = run(sdkTool("emulator"), ["-list-avds"], { timeoutMinutes: 1 })
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("INFO"));
  return avds.map((avd) => {
    const serial = running.find((r) => r.avd === avd)?.serial;
    return { platform: "android" as const, id: avd, name: avd, available: true, booted: !!serial, ...(serial ? { serial } : {}) };
  });
};

const listIos = (): Device[] => {
  const list = simctl(["list", "devices", "-j"]);
  if (list.status !== 0) throw infra("device-not-found", failed(list, "simctl list"));
  return parseSimctl(list.stdout).filter((d) => /iPhone/.test(d.name));
};

export const listDevices = (platform: Platform) => (platform === "ios" ? listIos() : listAndroid());

/** The device named `id`, or INFRA device-not-found. */
export const findDevice = (id: string): Device => {
  const platform = platformOf(id);
  const device = listDevices(platform).find((d) => d.id === id || d.serial === id);
  if (!device) throw infra("device-not-found", `no ${platform} device ${id}: rn2native device list --platform ${platform}`);
  return device;
};

/** The id the platform's tools take: the UDID, or the running emulator's serial. */
export const toolId = (id: string): string => {
  if (platformOf(id) === "ios" || SERIAL.test(id)) return id;
  const device = findDevice(id);
  if (!device.serial) throw infra("device-not-found", `${id} isn't running: rn2native device prepare --platform android --device ${id}`);
  return device.serial;
};

// --- Locks --------------------------------------------------------------------------------

export type Lock = { device: string; holder: string; taken_at: string };
export const holder = () => process.env.RN2NATIVE_RUN_ID ?? "local";
const lockFile = (id: string) => join(mainRoot(), "evidence/.rn2native/locks", `${fileKey(id)}.json`);
const readDeviceLock = (id: string): Lock | null => (existsSync(lockFile(id)) ? JSON.parse(readFileSync(lockFile(id), "utf8")) : null);

/** A lock older than the agent timeout belongs to a run that's gone. */
export const lockState = (lock: Lock | null, me: string, now: number, maxMinutes: number): "free" | "mine" | "stale" | "taken" =>
  !lock ? "free" : lock.holder === me ? "mine" : now - Date.parse(lock.taken_at) > maxMinutes * 60_000 ? "stale" : "taken";

/** INFRA device-locked when another run holds the device. */
export const checkLock = (id: string) => {
  const lock = readDeviceLock(id);
  if (lockState(lock, holder(), Date.now(), config().agent_timeout_minutes) === "taken")
    throw infra("device-locked", `${id} is locked by ${lock!.holder} since ${lock!.taken_at}`);
};

const takeLock = (id: string) => {
  checkLock(id);
  writeArtifact(lockFile(id), JSON.stringify({ device: canonicalId(id), holder: holder(), taken_at: new Date().toISOString() } satisfies Lock, null, 2));
};

// --- Evidence -----------------------------------------------------------------------------

export const deviceDir = (id: string) => join("evidence/devices", fileKey(id));
export const rel = (path: string) => relative(ROOT, path);

/** What `rn2native app install` last put on a device, so flows know which app they drive. */
export type Installed = { app: "rn" | "native"; variant: string; path: string; installed_at: string };
const installedFile = (id: string) => join(mainRoot(), "evidence/.rn2native/devices", `${fileKey(id)}.json`);
export const readInstalled = (id: string): Installed | null => (existsSync(installedFile(id)) ? JSON.parse(readFileSync(installedFile(id), "utf8")) : null);
export const writeInstalled = (id: string, installed: Installed) => writeArtifact(installedFile(id), JSON.stringify(installed, null, 2));

/** `versionName=…` in `dumpsys package` output, or null. */
export const parseVersionName = (dumpsys: string): string | null => /^\s*versionName=(\S+)/m.exec(dumpsys)?.[1] ?? null;

/**
 * The marketing version of the app installed on a device (Android versionName, iOS
 * CFBundleShortVersionString), or null when there's none or it can't be read.
 */
export const installedVersion = (id: string): string | null => {
  const target = toolId(id);
  if (platformOf(id) === "android") {
    const dump = adb(target, ["shell", "dumpsys", "package", appId("android")], 0.5);
    return dump.status === 0 ? parseVersionName(dump.stdout) : null;
  }
  const container = simctl(["get_app_container", target, appId("ios")], 0.5);
  if (container.status !== 0) return null;
  const plist = run("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(container.stdout.trim(), "Info.plist")], { timeoutMinutes: 0.5 });
  return plist.status === 0 && plist.stdout.trim() ? plist.stdout.trim() : null;
};

// --- Commands -----------------------------------------------------------------------------

/**
 * Devices of the RN reference device's model first, then the reference device, then the rest: a
 * skill takes the first available device, and the visual gate compares only screens of the
 * reference's size. The reference device holds the RN build, so native goes on a twin when there
 * is one.
 */
export const referenceModelFirst = (devices: Device[], referenceId: string | null): Device[] => {
  const model = (d: Device) => d.name.replace(/ \(iOS [\d.?]+\)$/, "");
  const ref = devices.find((d) => d.id === referenceId);
  if (!ref) return devices;
  const rank = (d: Device) => (d.id === ref.id ? 1 : model(d) === model(ref) ? 0 : 2);
  return [...devices].sort((a, b) => rank(a) - rank(b));
};

const list = (args: string[]): Result => {
  const { options } = parseArgs(args, ["platform"]);
  const [platform] = platformArg(options.platform);
  const devices = referenceModelFirst(listDevices(platform), config().rn_reference_devices?.[platform] ?? null).map((d) => ({ ...d, locked: lockState(readDeviceLock(d.id), holder(), Date.now(), config().agent_timeout_minutes) === "taken" }));
  return result("device list", "PASS", [], { devices });
};

const prepare = (args: string[]): Result => {
  const { options, flags } = parseArgs(args, ["platform", "device"], ["restart"]);
  const [platform] = platformArg(options.platform);
  const usage = "rn2native device prepare --platform ios|android --device <id> [--restart]";
  if (!options.device) throw new UsageError(usage);
  if (platformOf(options.device) !== platform) throw new UsageError(`${options.device} isn't an ${platform} device id`);
  // --restart: a long-running emulator that has slowed down (frames taking seconds, taps dropped)
  // boots cold again, as a lost network does (ensureOnline). Emulators only.
  if (flags.has("restart") && platform !== "android") throw new UsageError(`${usage}: --restart is for Android emulators`);
  const device = findDevice(options.device);
  takeLock(device.id);
  const serial = flags.has("restart") && device.booted ? restartEmulator(device) : boot(device.id);
  return result("device prepare", "PASS", [], {
    device: device.id,
    ...(serial ? { serial } : {}),
    name: device.name,
    booted_now: !device.booted || flags.has("restart"),
    restarted: flags.has("restart") && device.booted,
    lock: holder(),
  });
};

/**
 * Boots the device if it's off and waits until it's ready; returns the Android serial. A device
 * can shut down between commands (Simulator quit, the Mac slept), so commands that use a run's
 * device call this rather than trusting it's still up (`device prepare`, the journey gate).
 */
export const boot = (id: string): string | undefined => {
  const device = findDevice(id);
  // A simulator whose runtime was removed can never boot: the run needs another device.
  if (!device.available)
    throw new Stop("BLOCKED", {
      id: "device-unavailable",
      message: `${device.id} (${device.name}) is unavailable (its runtime was removed): start the checkpoint again on another device (rn2native device list --platform ${platformOf(id)})`,
    });
  if (platformOf(id) === "ios") {
    if (!device.booted) simctl(["boot", device.id], 1);
    const status = simctl(["bootstatus", device.id], BOOT_MINUTES);
    if (status.status !== 0) throw infra("boot-timeout", failed(status, `${device.id} didn't finish booting`));
    return undefined;
  }
  let serial = device.serial;
  if (!serial) {
    // Detached, so the emulator outlives this command.
    spawnSync("sh", ["-c", `nohup "$0" -avd "$1" ${EMULATOR_BOOT_ARGS.join(" ")} >/dev/null 2>&1 &`, sdkTool("emulator"), device.id]);
    const deadline = Date.now() + BOOT_MINUTES * 60_000;
    while (!serial && Date.now() < deadline) {
      sleep(2000);
      serial = parseAdbDevices(adb(null, ["devices"]).stdout).find((s) => avdOf(s) === device.id);
    }
    if (!serial) throw infra("boot-timeout", `${device.id} didn't appear in adb within ${BOOT_MINUTES} minutes`);
  }
  const ready = adb(serial, ["wait-for-device", "shell", "while [ -z \"$(getprop sys.boot_completed)\" ]; do sleep 1; done"], BOOT_MINUTES);
  if (ready.status !== 0) throw infra("boot-timeout", failed(ready, `${device.id} didn't finish booting`));
  quietEmulator(serial);
  return serial;
};

/**
 * The Play Store's background updates load the emulator (system_server near 100% CPU) and fill its
 * data partition, and neither app needs the store: RN captures failed at a different step each
 * attempt until it was disabled (2026-12-05). Disabled on every boot, since a wiped AVD re-enables it;
 * `adb shell pm enable com.android.vending` turns it back on. A failure here doesn't stop the boot.
 */
export const PLAY_STORE = "com.android.vending";
const quietEmulator = (serial: string) => {
  adb(serial, ["shell", "pm", "disable-user", "--user", "0", PLAY_STORE], 1);
};

export const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Maestro reads the device's UI; this is its driver working end to end. */
const maestroAlive = (id: string, reinstall = false) =>
  withScratchTmp(process.env, (env) =>
    run("maestro", ["--device", id, "hierarchy", "--compact", ...(reinstall ? ["--reinstall-driver"] : ["--no-reinstall-driver"])], { env, timeoutMinutes: 3 }),
  );

/**
 * Whether Android has validated the active network's internet access, from `dumpsys connectivity`:
 * its NetworkAgentInfo's capabilities hold VALIDATED. Null when there's no active network to read.
 * An emulator left running for a day can lose it ("No internet"), and every backend request then fails.
 */
export const networkValidated = (dumpsys: string): boolean | null => {
  const active = dumpsys.match(/Active default network: (\d+)/)?.[1];
  if (!active) return null;
  const agent = dumpsys.split("\n").find((line) => line.includes(`NetworkAgentInfo{network{${active}}`));
  const capabilities = agent?.match(/Capabilities: (\S+)/)?.[1];
  return capabilities ? capabilities.split("&").includes("VALIDATED") : null;
};

const emulatorOnline = (serial: string) => networkValidated(adb(serial, ["shell", "dumpsys", "connectivity"], 1).stdout) === true;

/** Stops a running emulator and boots its AVD cold again (EMULATOR_BOOT_ARGS): the cure for a lost network or a slowed one. */
const restartEmulator = (device: Device): string | undefined => {
  if (device.serial) adb(device.serial, ["emu", "kill"], 1);
  const deadline = Date.now() + BOOT_MINUTES * 60_000;
  while (Date.now() < deadline && parseAdbDevices(adb(null, ["devices"]).stdout).includes(device.serial ?? "")) sleep(2000);
  return boot(device.id);
};

/**
 * An Android emulator without validated internet fails every backend request (sign-in, flows,
 * backups): restart it cold, which brings the network back. iOS simulators share the host's network.
 * Run by `device doctor`, and before RN captures and the journey gate on Android.
 */
export const ensureOnline = (id: string): { name: "network"; ok: boolean; repaired?: boolean; message?: string } => {
  if (platformOf(id) !== "android") return { name: "network", ok: true };
  const device = findDevice(id);
  if (!device.serial || emulatorOnline(device.serial)) return { name: "network", ok: true };
  restartEmulator(device);
  const serial = findDevice(device.id).serial;
  let online = false;
  // A cold boot can take a few minutes to validate its network (2026-12-05: still unvalidated at 60s).
  for (let i = 0; i < 90 && serial && !(online = emulatorOnline(serial)); i++) sleep(2000);
  return { name: "network", ok: online, repaired: true, ...(online ? {} : { message: `${device.id} has no validated internet after a cold restart` }) };
};

const doctor = (args: string[]): Result => {
  const { options } = parseArgs(args, ["platform", "device"]);
  const [platform] = platformArg(options.platform);
  if (!options.device) throw new UsageError("rn2native device doctor --platform ios|android --device <id>");
  checkLock(options.device);
  const checks: Array<{ name: string; ok: boolean; repaired?: boolean; message?: string }> = [];
  if (platform === "android") {
    let server = adb(null, ["devices"], 0.5);
    if (server.status !== 0) {
      adb(null, ["kill-server"], 0.5);
      server = adb(null, ["start-server"], 1);
      checks.push({ name: "adb-server", ok: server.status === 0, repaired: true, ...(server.status === 0 ? {} : { message: failed(server, "adb start-server") }) });
    } else checks.push({ name: "adb-server", ok: true });
  }
  const device = findDevice(options.device);
  checks.push({ name: "booted", ok: device.booted, ...(device.booted ? {} : { message: `run rn2native device prepare --platform ${platform} --device ${device.id}` }) });
  if (device.booted) {
    const id = toolId(device.id);
    let driver = maestroAlive(id);
    if (driver.status !== 0) {
      driver = maestroAlive(id, true);
      checks.push({ name: "maestro-driver", ok: driver.status === 0, repaired: true, ...(driver.status === 0 ? {} : { message: failed(driver, "maestro hierarchy") }) });
    } else checks.push({ name: "maestro-driver", ok: true });
  }
  if (platform === "android" && device.booted) checks.push(ensureOnline(device.id));
  const bad = checks.filter((c) => !c.ok);
  const id = (name: string) => (name === "maestro-driver" ? "driver-failed" : name === "network" ? "device-offline" : "device-not-found");
  return result("device doctor", bad.length ? "INFRA" : "PASS", bad.map((c) => ({ id: id(c.name), message: `${c.name}: ${c.message}` })), { checks });
};

/**
 * Shuts down the platform's booted devices that no other run holds (a `taken` lock): the iPhone
 * simulators, or the emulators (`emu kill`). Each step boots what it needs again (`boot`), so
 * `rn2native run` uses this to free the memory of a platform its next step doesn't use: iOS simulators
 * beside the emulator and Gradle filled swap and slowed Android captures (2026-11-21, -23, -25).
 * The ids it shut down.
 */
export const shutdownPlatform = (platform: Platform): string[] => {
  const me = holder();
  const now = Date.now();
  const booted = listDevices(platform).filter((d) => d.booted && lockState(readDeviceLock(d.id), me, now, config().agent_timeout_minutes) !== "taken");
  for (const d of booted) {
    if (platform === "ios") simctl(["shutdown", d.id], 1);
    else if (d.serial) adb(d.serial, ["emu", "kill"], 1);
  }
  return booted.map((d) => d.id);
};

/** Releases `id`'s lock unless another run holds it; true when a lock was removed. */
export const releaseLock = (id: string): boolean => {
  const lock = readDeviceLock(id);
  if (!lock || lockState(lock, holder(), Date.now(), config().agent_timeout_minutes) === "taken") return false;
  rmSync(lockFile(id));
  return true;
};

const release = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device"]);
  if (!options.device) throw new UsageError("rn2native device release --device <id>");
  const lock = readDeviceLock(options.device);
  const state = lockState(lock, holder(), Date.now(), config().agent_timeout_minutes);
  if (state === "taken") throw new Stop("BLOCKED", { id: "lock-not-held", message: `${options.device} is locked by ${lock!.holder}, not this run (${holder()})` });
  if (lock) rmSync(lockFile(options.device));
  return result("device release", "PASS", [], { device: options.device, released: !!lock });
};

const hierarchy = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device"]);
  if (!options.device) throw new UsageError("rn2native device hierarchy --device <id>");
  checkLock(options.device);
  const tree = maestroAlive(toolId(options.device));
  if (tree.status !== 0) throw infra("driver-failed", failed(tree, "maestro hierarchy"));
  const path = writeArtifact(join(ROOT, deviceDir(options.device), `${stamp()}-hierarchy.csv`), tree.stdout);
  return result("device hierarchy", "PASS", [], { path: rel(path), elements: tree.stdout.split("\n").filter(Boolean).length - 1 });
};

const NAME = /^[\w.-]+$/;

/** Saves a PNG of the screen; used by flows' callers and `device screenshot`. */
export const screenshot = (id: string, path: string) => {
  const target = toolId(id);
  writeArtifact(path, "");
  if (platformOf(id) === "ios") {
    const shot = simctl(["io", target, "screenshot", path], 1);
    if (shot.status !== 0) throw infra("device-not-found", failed(shot, "screenshot"));
    return;
  }
  const shot = spawnSync(sdkTool("adb"), ["-s", target, "exec-out", "screencap", "-p"], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (shot.status !== 0 || !shot.stdout?.length) throw infra("device-not-found", `screencap failed: ${shot.stderr?.toString().trim()}`);
  writeFileSync(path, shot.stdout);
};

const screenshotCommand = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device", "name"]);
  if (!options.device || !options.name) throw new UsageError("rn2native device screenshot --device <id> --name <name>");
  if (!NAME.test(options.name)) throw new UsageError("--name is letters, digits, dots, dashes and underscores");
  checkLock(options.device);
  const path = join(ROOT, deviceDir(options.device), `${stamp()}-${options.name}.png`);
  screenshot(options.device, path);
  return result("device screenshot", "PASS", [], { path: rel(path) });
};

/** Local time as `log show --start` takes it. */
export const localTime = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const logs = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device", "since"]);
  const since = options.since ? new Date(options.since) : null;
  if (!options.device || !since || Number.isNaN(since.getTime())) throw new UsageError("rn2native device logs --device <id> --since <iso>");
  checkLock(options.device);
  const id = toolId(options.device);
  let text: string;
  if (platformOf(options.device) === "ios") {
    // Only the app's own process, without Apple's frameworks: the simulator logs a great deal besides.
    const container = simctl(["get_app_container", id, appId("ios")], 0.5).stdout.trim();
    const executable = container ? container.split("/").pop()!.replace(/\.app$/, "") : null;
    const show = run("xcrun", ["simctl", "spawn", id, "log", "show", "--style", "compact", "--start", localTime(since), ...(executable ? ["--predicate", `process == "${executable}" AND NOT subsystem BEGINSWITH "com.apple"`] : [])], {
      timeoutMinutes: 3,
    });
    if (show.status !== 0) throw infra("device-not-found", failed(show, "log show"));
    text = show.stdout;
  } else {
    const pid = adb(id, ["shell", "pidof", appId("android")], 0.5).stdout.trim();
    const cat = adb(id, ["logcat", "-d", "-v", "threadtime", "-T", (since.getTime() / 1000).toFixed(3), ...(pid ? [`--pid=${pid}`] : [])], 3);
    if (cat.status !== 0) throw infra("device-not-found", failed(cat, "logcat"));
    text = cat.stdout;
  }
  const path = writeArtifact(join(ROOT, deviceDir(options.device), `${stamp()}-logs.txt`), redact(text, accountSecrets()));
  return result("device logs", "PASS", [], { path: rel(path), lines: text.split("\n").length - 1 });
};

export const device = (args: string[]): Result => {
  const [sub, ...rest] = args;
  const commands: Record<string, (a: string[]) => Result> = { list, prepare, doctor, release, hierarchy, screenshot: screenshotCommand, logs };
  if (!commands[sub]) throw new UsageError("rn2native device list|prepare|doctor|release|hierarchy|screenshot|logs");
  return commands[sub](rest);
};
