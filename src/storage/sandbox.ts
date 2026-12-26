// Files in the app's sandbox on a simulator or emulator, by path relative to the sandbox root
// (the iOS data container; Android's app data dir, through `run-as`, so a debuggable build).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { appId, platformOf, sdkTool, toolId } from "../cli/device.ts";

export type Sandbox = {
  platform: "ios" | "android";
  read(path: string): Buffer | null;
  write(path: string, bytes: Buffer): void;
  remove(path: string): void;
  /** Stops the app, so it neither holds nor later overwrites the files replaced. */
  stop(): void;
};

const MAX = 512 * 1024 * 1024;
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** `run-as … sh -c` output starting with 1 (the file follows) or 0 (no such file). */
export const parseRead = (output: Buffer, path: string): Buffer | null => {
  const marker = output.subarray(0, 1).toString();
  if (marker === "0") return null;
  if (marker !== "1") throw new Error(`couldn't read ${path} (run-as needs a debuggable build): ${output.toString().trim().slice(0, 300)}`);
  return output.subarray(1);
};

export const iosSandbox = (udid: string, bundleId = appId("ios")): Sandbox => {
  const container = () => execFileSync("xcrun", ["simctl", "get_app_container", udid, bundleId, "data"], { encoding: "utf8" }).trim();
  return {
    platform: "ios",
    read: (path) => {
      const file = join(container(), path);
      return existsSync(file) ? readFileSync(file) : null;
    },
    write: (path, bytes) => {
      const file = join(container(), path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    },
    remove: (path) => rmSync(join(container(), path), { force: true }),
    stop: () => {
      try {
        execFileSync("xcrun", ["simctl", "terminate", udid, bundleId], { stdio: "ignore" });
      } catch {}
    },
  };
};

export const androidSandbox = (serial: string, packageName = appId("android")): Sandbox => {
  const adb = (args: string[], input?: Buffer) => execFileSync(sdkTool("adb"), ["-s", serial, ...args], { input, maxBuffer: MAX });
  return {
    platform: "android",
    read: (path) => parseRead(adb(["exec-out", "run-as", packageName, "sh", "-c", `if [ -f ${shellQuote(path)} ]; then printf 1; cat ${shellQuote(path)}; else printf 0; fi`]), path),
    write: (path, bytes) => {
      const dir = path.split("/").slice(0, -1).join("/") || ".";
      adb(["exec-in", "run-as", packageName, "sh", "-c", `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(path)}`], bytes);
    },
    remove: (path) => {
      adb(["shell", "run-as", packageName, "rm", "-f", path]);
    },
    stop: () => {
      try {
        adb(["shell", "am", "force-stop", packageName]);
      } catch {}
    },
  };
};

/** The app's sandbox on device `id` (a simulator UDID or an emulator serial, as rn2native names devices). */
export const sandboxFor = (id: string): Sandbox => (platformOf(id) === "ios" ? iosSandbox(toolId(id)) : androidSandbox(toolId(id)));
