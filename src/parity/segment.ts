// Splits a Maestro flow into checkpoint segments (docs/PARITY_EVALUATION.md §3.2).
//
// The probe keeps only the latest state, and Maestro can't run a host command mid-flow, so a
// checkpoint is a segment boundary: the runner runs a segment, pulls the probe's records, then
// runs the next. A boundary falls after every top-level arrival assertion on a screen's root id
// (`extendedWaitUntil` / `assertVisible` on an id matching the project's `screen_test_id` pattern)
// and after the launch subflow, which ends on the signed-in launch screen (`launch`).
//
// Segments are written outside the flow's directory, so relative runFlow paths are made absolute.
// Only the first segment keeps the flow's `# fixture:` header: the fixture is seeded once.

import { dirname, resolve } from "node:path";
import { parseAllDocuments, stringify } from "yaml";

import { launchScreen, screenOfRootId, screenTestIdPattern } from "../launch.ts";

export type Segment = { index: number; checkpoint: string; yaml: string };

type Command = Record<string, any> | string;

/** The screen a top-level command asserts arrival on, if any. */
export const arrivalScreen = (command: Command, pattern: RegExp | null = screenTestIdPattern()): string | null => {
  if (typeof command !== "object" || command === null) return null;
  const target = command.extendedWaitUntil?.visible ?? command.assertVisible;
  const id = typeof target === "string" ? target : target?.id;
  return typeof id === "string" ? screenOfRootId(id, pattern) : null;
};

const isLaunch = (command: Command): boolean => {
  if (typeof command !== "object" || command === null || !("runFlow" in command)) return false;
  const target = command.runFlow;
  const file = typeof target === "string" ? target : target?.file;
  return typeof file === "string" && /(^|\/)launch\.yaml$/.test(file);
};

const absolutePaths = (value: any, base: string): any => {
  if (Array.isArray(value)) return value.map((item) => absolutePaths(item, base));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, any> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === "runFlow" && typeof inner === "string") out[key] = resolve(base, inner);
    else if (key === "file" && typeof inner === "string") out[key] = resolve(base, inner);
    else out[key] = absolutePaths(inner, base);
  }
  return out;
};

/**
 * The operations a flow holds (`# hold: Flow, CheckAuthAndAccess`): seeded as a hold mock, so the
 * app never gets an answer to them and the screen waiting for them stays in its loading state.
 */
export const flowHolds = (text: string): string[] => headerOperations(text, "hold");

/**
 * The operations a flow empties (`# empty: Flow`): seeded as an empty mock, so every list at the top
 * of their responses reaches the app empty and the screen shows its empty state, whatever the server
 * holds for the clock's date.
 */
export const flowEmpties = (text: string): string[] => headerOperations(text, "empty");

/**
 * The operations a flow fails (`# fail: CheckAuthAndAccess, RefreshToken`): seeded as a fail mock, so
 * they are never sent and the app gets a GraphQL error for them, and takes its error path.
 */
export const flowFails = (text: string): string[] => headerOperations(text, "fail");

/**
 * The server backup a flow's state has (`# backup: empty`: none, as RN's `--backup empty` mock
 * answers the Viewer query), or null when the flow doesn't say. A flow states it itself so every
 * run of it, the RN capture and the native journey alike, gets the mock and signs in with it.
 */
export const flowBackup = (text: string): "empty" | null => (/^#\s*backup:\s*empty\s*$/m.test(text) ? "empty" : null);

const headerOperations = (text: string, key: string): string[] =>
  (text.match(new RegExp(`^#\\s*${key}:\\s*(.*)$`, "m"))?.[1] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

/** Splits flow text (header document + command list) into checkpoint segments. */
export const segmentFlow = (
  text: string,
  flowPath: string,
  conventions: { pattern: RegExp | null; launch: string } = { pattern: screenTestIdPattern(), launch: launchScreen("signed-in") ?? "Launch" },
): Segment[] => {
  const documents = parseAllDocuments(text);
  if (documents.length !== 2) throw new Error(`${flowPath}: expected a config document and a command list`);
  const config = documents[0].toJS() as Record<string, any>;
  const commands = absolutePaths(documents[1].toJS(), dirname(resolve(flowPath))) as Command[];
  if (!Array.isArray(commands)) throw new Error(`${flowPath}: the second document isn't a command list`);
  const fixture = text.match(/^#\s*fixture:\s*([a-z0-9-]+)\s*$/m)?.[1];

  const groups: Array<{ checkpoint: string; commands: Command[] }> = [];
  let current: Command[] = [];
  for (const command of commands) {
    current.push(command);
    const screen = arrivalScreen(command, conventions.pattern) ?? (isLaunch(command) ? conventions.launch : null);
    if (screen) {
      groups.push({ checkpoint: screen, commands: current });
      current = [];
    }
  }
  if (current.length) groups.push({ checkpoint: "end", commands: current });

  return groups.map((group, index) => ({
    index,
    checkpoint: group.checkpoint,
    yaml:
      (index === 0 && fixture ? `# fixture: ${fixture}\n` : "") +
      stringify({ ...config, name: `${config.name ?? "flow"} [${index + 1}/${groups.length} ${group.checkpoint}]` }) +
      "---\n" +
      stringify(group.commands, { lineWidth: 0 }),
  }));
};
