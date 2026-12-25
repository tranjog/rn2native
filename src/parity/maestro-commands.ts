// Maestro's command names, for `rn2native tests check` (checkFlow's `flow-command`): Maestro refuses a
// flow with an unknown command before running any step, so a flow locked with one can never be
// captured or pass (auth.login sign-in-request locked `- delay: 1000`, 2026-11-22). A command
// Maestro adds needs adding here before a flow may use it.

import { parseAllDocuments } from "yaml";

export const MAESTRO_COMMANDS = new Set([
  "addMedia",
  "assertNoDefectsWithAI",
  "assertNotVisible",
  "assertTrue",
  "assertVisible",
  "assertWithAI",
  "back",
  "clearKeychain",
  "clearState",
  "copyTextFrom",
  "doubleTapOn",
  "eraseText",
  "evalScript",
  "extendedWaitUntil",
  "extractTextWithAI",
  "hideKeyboard",
  "inputRandomEmail",
  "inputRandomNumber",
  "inputRandomPersonName",
  "inputRandomText",
  "inputText",
  "killApp",
  "launchApp",
  "longPressOn",
  "openLink",
  "pasteText",
  "pressKey",
  "repeat",
  "retry",
  "runFlow",
  "runScript",
  "scroll",
  "scrollUntilVisible",
  "setAirplaneMode",
  "setClipboard",
  "setLocation",
  "setOrientation",
  "setPermissions",
  "startRecording",
  "stopApp",
  "stopRecording",
  "swipe",
  "takeScreenshot",
  "tapOn",
  "toggleAirplaneMode",
  "travel",
  "waitForAnimationToEnd",
]);

/** A command's name: the string itself (`- back`) or the map's one key (`- tapOn: …`). */
const nameOf = (command: unknown): string | null =>
  typeof command === "string" ? command : command && typeof command === "object" && !Array.isArray(command) ? (Object.keys(command)[0] ?? null) : null;

/** Every command name in `commands`, nested ones (runFlow, repeat and retry `commands`) included. */
const names = (commands: unknown): string[] =>
  !Array.isArray(commands)
    ? []
    : commands.flatMap((command) => {
        const name = nameOf(command);
        const body = name && typeof command === "object" ? (command as Record<string, unknown>)[name] : null;
        const nested = body && typeof body === "object" && "commands" in body ? names((body as { commands: unknown }).commands) : [];
        return [...(name ? [name] : []), ...nested];
      });

/**
 * The commands of a flow (its config's onFlowStart/onFlowComplete and its command list) that
 * Maestro doesn't have, with the line each is on. Null when the flow isn't two YAML documents.
 */
export const unknownCommands = (text: string): Array<{ name: string; line: number }> | null => {
  const documents = parseAllDocuments(text);
  if (documents.length !== 2 || documents.some((document) => document.errors.length)) return null;
  const config = (documents[0].toJS() ?? {}) as Record<string, unknown>;
  const all = [...names(config.onFlowStart), ...names(config.onFlowComplete), ...names(documents[1].toJS())];
  const lines = text.split("\n");
  return [...new Set(all.filter((name) => !MAESTRO_COMMANDS.has(name)))].map((name) => ({
    name,
    line: lines.findIndex((line) => new RegExp(`^\\s*-?\\s*${name}\\s*(:|$)`).test(line)) + 1,
  }));
};
