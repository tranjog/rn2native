// RN reference captures without the owner (#45): `rn2native run` captures a missing reference itself on the
// platform's RN reference device (`rn_reference_devices` in .rn2native/config.json). It builds the RN E2E
// app from the pinned checkout when its build is stale, installs it when the device has anything
// else (or an older build), then runs `rn2native reference capture`. A platform without a reference device
// stays an owner step.

import { build, install } from "./app.ts";
import { type Platform } from "./paths.ts";
import { boot, ensureOnline, readInstalled } from "./device.ts";
import { reference } from "./reference.ts";
import { type Result, Stop } from "./result.ts";
import { config } from "./util.ts";

/** The RN reference device for `platform`, or null when none is configured. */
export const referenceDevice = (platform: Platform): string | null => config().rn_reference_devices?.[platform] ?? null;

/** Whether the device needs the RN build installed: anything but an rn2native-installed RN build at least as new. */
export const needsRnInstall = (installed: { app: string; installed_at: string } | null, builtAt: string): boolean =>
  !installed || installed.app !== "rn" || installed.installed_at < builtAt;

/** `rn2native reference capture <args>` on the platform's reference device, after making sure it runs the pinned RN build. */
export const captureReference = (args: string[], platform: Platform, options: { unlocked?: boolean } = {}): Result => {
  const device = referenceDevice(platform);
  if (!device) throw new Stop("BLOCKED", { id: "awaiting-owner", message: `no RN reference device for ${platform} (rn_reference_devices in .rn2native/config.json)` });
  const built = build(["--platform", platform, "--app", "rn", "--variant", "e2e"]);
  if (built.status !== "PASS") return built;
  boot(device);
  const network = ensureOnline(device);
  if (!network.ok) throw new Stop("INFRA", { id: "device-offline", message: network.message ?? `${device} is offline` });
  const builtAt = String((built.data as { built_at?: string }).built_at ?? new Date().toISOString());
  if (needsRnInstall(readInstalled(device), builtAt)) {
    const installed = install(["--device", device, "--app", "rn", "--transition", "fresh", "--replace"]);
    if (installed.status !== "PASS") return installed;
  }
  return reference(["capture", ...args, "--device", device, "--replace"], options);
};
