// rn2native init --rn <path> [--dry-run] (docs/init.md): reads the RN app and sets the project up
// to port it. Writes .rn2native/analysis.json (every fact with the files it came from) and adds what
// it found to .rn2native/config.json, never changing a key already set. PASS when nothing is left
// to settle; BLOCKED with the questions only the owner can answer, after writing what it could.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { analyze } from "../analyze/index.ts";
import { mergeConfig, proposedConfig, proposedEndpoints } from "../analyze/config.ts";
import { CONFIG_DIR, ROOT } from "../home.ts";
import { type Result, UsageError, result } from "./result.ts";
import { parseArgs } from "./util.ts";

const USAGE = "rn2native init --rn <path to the RN app> [--dry-run]";

export const init = (args: string[], root = ROOT): Result => {
  const { options, flags } = parseArgs(args, ["rn"], ["dry-run"]);
  if (!options.rn) throw new UsageError(USAGE);
  if (!existsSync(resolve(options.rn))) throw new UsageError(`${USAGE}: ${options.rn} doesn't exist`);
  const analysis = analyze(options.rn, root);
  const configPath = join(root, CONFIG_DIR, "config.json");
  const existing = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  const merge = mergeConfig(existing, analysis.project ? proposedConfig(analysis, root) : {});
  if (!flags.has("dry-run")) {
    mkdirSync(join(root, CONFIG_DIR), { recursive: true });
    writeFileSync(join(root, CONFIG_DIR, "analysis.json"), `${JSON.stringify(analysis, null, 2)}\n`);
    if (merge.added.length) writeFileSync(configPath, `${JSON.stringify(merge.config, null, 2)}\n`);
  }
  // The REST endpoints, named, when the project has no list yet.
  const endpointsPath = join(root, "shared/api/endpoints.json");
  const endpoints = analysis.project && merge.config.data?.api !== "graphql" ? proposedEndpoints(analysis) : null;
  const writesEndpoints = Boolean(endpoints) && !existsSync(endpointsPath);
  if (writesEndpoints && !flags.has("dry-run")) {
    mkdirSync(join(root, "shared/api"), { recursive: true });
    writeFileSync(endpointsPath, `${JSON.stringify(endpoints, null, 2)}\n`);
  }
  const data = {
    rn_root: analysis.rn_root,
    kind: analysis.project?.kind.value ?? null,
    stack: { ...analysis.stack, storage: analysis.stack.storage.value?.kind ?? null, other_storage: analysis.stack.storage.others },
    libraries: analysis.libraries.length,
    unmapped: analysis.unmapped,
    config_added: merge.added,
    config_differs: merge.differs,
    notes: analysis.notes,
    sign_in: analysis.stack.code?.sign_in ? { kind: analysis.stack.code.sign_in.kind, call: analysis.stack.code.sign_in.call, seedable: analysis.stack.code.sign_in.seedable } : null,
    session_keys: analysis.stack.code?.session_keys.map((k) => `${k.key} (${k.store})`) ?? [],
    written: flags.has("dry-run") ? [] : [`${CONFIG_DIR}/analysis.json`, ...(merge.added.length ? [`${CONFIG_DIR}/config.json`] : []), ...(writesEndpoints ? ["shared/api/endpoints.json"] : [])],
  };
  // A question already answered in the config isn't asked.
  const open = analysis.questions.filter((q) => !configured(merge.config, q.key));
  if (open.length) return result("init", "BLOCKED", open.map((q) => ({ id: q.id, message: `${q.message} (set ${q.key})` })), data);
  return result("init", "PASS", [], data);
};

/** Whether a dotted config key holds a value. */
const configured = (config: Record<string, any>, key: string) => key.split(".").reduce<any>((value, part) => value?.[part], config) !== undefined;
