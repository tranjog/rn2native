// The ported app's identity: its ids, the Xcode project and the Android namespace, from the "app"
// block of .rn2native/config.json. Everything rn2native builds, installs, generates or scaffolds
// takes these names from here.
//
//   "app": {
//     "ios": { "bundle_id": "com.example.app", "project": "ios/Example.xcodeproj", "scheme": "Example", "product": "Example" },
//     "android": { "application_id": "com.example.app", "namespace": "com.example" }
//   }
//
// `product` is the built .app's name (default: the scheme). The Android `namespace` is the root of
// the project's packages: <namespace>.core, <namespace>.designsystem, <namespace>.testing and
// <namespace>.feature.<feature>; the app module's own package is `app_package` (default: the
// application id).

import { existsSync, readFileSync } from "node:fs";

import { configFile } from "./home.ts";

export type AppIdentity = {
  ios: { bundle_id: string; project: string; scheme: string; product?: string };
  android: { application_id: string; namespace: string; app_package?: string };
};

export class AppUnset extends Error {}

const PACKAGE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/** The "app" block, checked: a missing or malformed one throws AppUnset, naming what to set. */
export const appIdentity = (path = configFile("config.json")): AppIdentity => {
  const raw = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { app?: AppIdentity }).app : undefined;
  const missing = [
    ["app.ios.bundle_id", raw?.ios?.bundle_id],
    ["app.ios.project", raw?.ios?.project],
    ["app.ios.scheme", raw?.ios?.scheme],
    ["app.android.application_id", raw?.android?.application_id],
    ["app.android.namespace", raw?.android?.namespace],
  ].filter(([, value]) => !value).map(([key]) => key);
  if (!raw || missing.length) throw new AppUnset(`.rn2native/config.json lacks ${missing.join(", ") || "app"} (docs/configuration.md)`);
  if (!PACKAGE.test(raw.android.namespace)) throw new AppUnset(`app.android.namespace "${raw.android.namespace}" isn't a package name like com.example`);
  return raw;
};

export const appIds = (app = appIdentity()) => ({ ios: app.ios.bundle_id, android: app.android.application_id });

/** The built .app's name: `product`, else the scheme. */
export const iosProduct = (app = appIdentity()) => app.ios.product ?? app.ios.scheme;

/** A package under the namespace: androidPackage("core.generated") → com.example.core.generated. */
export const androidPackage = (part: string, app = appIdentity()) => `${app.android.namespace}.${part}`;

/** The app module's own package. */
export const androidAppPackage = (app = appIdentity()) => app.android.app_package ?? app.android.application_id;

/** A package as a source directory: com.example.core → com/example/core. */
export const packagePath = (pkg: string) => pkg.replaceAll(".", "/");
