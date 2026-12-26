// The project's launch and screen conventions, from .rn2native/config.json (rn2native init detects
// them from the RN app's navigation; docs/init.md):
//
//   "launch": { "signed-in": { "screen": "Home", "test_id": "HomeScreen" },
//               "signed-out": { "screen": "Welcome", "test_id": "WelcomeScreen" } },
//   "screen_test_id": "^([A-Za-z0-9]+)Screen$"
//
// `launch` is the screen each session opens on and the test ID that shows it has loaded.
// `screen_test_id` is the pattern of a screen's root test ID, with the screen's name as its group:
// a flow that waits for one has arrived on that screen.

import { existsSync, readFileSync } from "node:fs";

import { configFile } from "./home.ts";

export type Session = "signed-in" | "signed-out";
export type LaunchSettings = Partial<Record<Session, { screen: string; test_id?: string }>>;

const read = (path: string): { launch?: LaunchSettings; screen_test_id?: string } => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});

export class LaunchUnset extends Error {}

export const launchSettings = (path = configFile("config.json")): LaunchSettings => read(path).launch ?? {};

/** The screen a session launches on, when the config says. */
export const launchScreen = (session: string, launch = launchSettings()): string | undefined => launch[session as Session]?.screen;

/** The test IDs any launch ends on; LaunchUnset when the config names none. */
export const rootTestIds = (launch = launchSettings()): string[] => {
  const ids = [...new Set(Object.values(launch).map((entry) => entry?.test_id).filter((id): id is string => Boolean(id)))];
  if (!ids.length) throw new LaunchUnset('.rn2native/config.json names no launch test ID: run rn2native init, or set "launch" (docs/init.md)');
  return ids;
};

/** The root test ID pattern, or null when the config has none. */
export const screenTestIdPattern = (path = configFile("config.json")): RegExp | null => {
  const source = read(path).screen_test_id;
  return source ? new RegExp(source) : null;
};

/** The screen a root test ID belongs to, by the pattern; null for any other ID. */
export const screenOfRootId = (id: string, pattern = screenTestIdPattern()): string | null => (pattern ? (id.match(pattern)?.[1] ?? null) : null);
