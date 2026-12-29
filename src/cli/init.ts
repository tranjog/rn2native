// rn2native init --rn <path> [--dry-run] (docs/init.md): reads the RN app and sets the project up
// to port it. Writes .rn2native/analysis.json (every fact with the files it came from) and adds what
// it found to .rn2native/config.json, never changing a key already set. PASS when nothing is left
// to settle; BLOCKED with the questions only the owner can answer, after writing what it could.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { analyze } from "../analyze/index.ts";
import { mergeConfig, proposedConfig, proposedEndpoints } from "../analyze/config.ts";
import { scaffoldFiles } from "../analyze/scaffold.ts";
import { CONFIG_DIR, ROOT } from "../home.ts";
import { type Result, UsageError, result } from "./result.ts";
import { agentExcludesFile } from "./worktree.ts";
import { parseArgs } from "./util.ts";

const USAGE = "rn2native init --rn <path to the RN app> [--dry-run]";

export const init = (args: string[], root = ROOT): Result => {
  const { options, flags } = parseArgs(args, ["rn"], ["dry-run"]);
  if (!options.rn) throw new UsageError(USAGE);
  if (!existsSync(resolve(options.rn))) throw new UsageError(`${USAGE}: ${options.rn} doesn't exist`);
  const analysis = analyze(options.rn, root);
  const configPath = join(root, CONFIG_DIR, "config.json");
  const existing = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  // An app below its repository's top (a monorepo, a starter kit): where it sits under reference/rn.
  const top = git(resolve(options.rn), ["rev-parse", "--show-toplevel"]);
  const appDir = top && analysis.project ? relative(realpathSync(top), realpathSync(resolve(root, analysis.rn_root))) : "";
  const merge = mergeConfig(existing, analysis.project ? { ...proposedConfig(analysis, root), ...(appDir ? { rn_app_dir: appDir } : {}) } : {});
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
  // The hooks and the RN probe for the app's stack; a file the project has is never replaced.
  const listed = existsSync(endpointsPath) ? (JSON.parse(readFileSync(endpointsPath, "utf8")).endpoints ?? []) : (endpoints?.endpoints ?? []);
  const rnValues = merge.config.secrets?.rn_values as string | undefined;
  const scaffold = analysis.project
    ? [
        ...scaffoldFiles(analysis, listed),
        // The files agents never receive from the reference: the defaults, and the file of the app's own values.
        { path: join(CONFIG_DIR, "agent-excludes"), content: agentExcludesFile(rnValues ? [join(appDir, rnValues)] : []) },
      ]
    : [];
  const scaffolded = scaffold.filter((file) => !existsSync(join(root, file.path)));
  if (!flags.has("dry-run"))
    for (const file of scaffolded) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.content);
      if (file.executable) chmodSync(join(root, file.path), 0o755);
    }
  const reference = flags.has("dry-run") ? null : pinReference(root, resolve(options.rn));
  const data = {
    rn_root: analysis.rn_root,
    reference,
    kind: analysis.project?.kind.value ?? null,
    stack: { ...analysis.stack, storage: analysis.stack.storage.value?.kind ?? null, other_storage: analysis.stack.storage.others },
    libraries: analysis.libraries.length,
    unmapped: analysis.unmapped,
    config_added: merge.added,
    config_differs: merge.differs,
    notes: [
      ...analysis.notes,
      ...(scaffolded.some((file) => file.path.endsWith("hooks/sign-in") && file.content.includes("process.env.RN2NATIVE_API_URL ?? null"))
        ? ["the sign-in hook needs the API's base URL, which the app reads at run time: set RN2NATIVE_API_URL where rn2native runs"]
        : []),
    ],
    sign_in: analysis.stack.code?.sign_in ? { kind: analysis.stack.code.sign_in.kind, call: analysis.stack.code.sign_in.call, seedable: analysis.stack.code.sign_in.seedable } : null,
    session_keys: analysis.stack.code?.session_keys.map((k) => `${k.key} (${k.store})`) ?? [],
    navigation_state_keys: analysis.stack.code?.navigation_state_keys?.map((k) => k.key) ?? [],
    scaffold: { written: scaffolded.map((file) => file.path), kept: scaffold.filter((file) => !scaffolded.includes(file)).map((file) => file.path) },
    written: flags.has("dry-run") ? [] : [`${CONFIG_DIR}/analysis.json`, ...(merge.added.length ? [`${CONFIG_DIR}/config.json`] : []), ...(writesEndpoints ? ["shared/api/endpoints.json"] : []), ...scaffolded.map((file) => file.path)],
  };
  // A question already answered in the config isn't asked.
  const open = analysis.questions.filter((q) => !configured(merge.config, q.key));
  if (open.length) return result("init", "BLOCKED", open.map((q) => ({ id: q.id, message: `${q.message} (set ${q.key}${q.suggested ? ` to ${q.suggested}` : ""})`, key: q.key, ...(q.suggested ? { suggested: q.suggested } : {}) })), data);
  return result("init", "PASS", [], data);
};

const git = (cwd: string, args: string[]) => {
  const out = spawnSync("git", args, { cwd, encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : null;
};

/**
 * Pins the RN app's commit at reference/rn, the commit the reference builds are checked against:
 * a submodule entry (its origin URL in .gitmodules, the commit in the index), staged and not cloned.
 * Nothing when the project already pins one, or the RN app isn't in a git repository with an origin.
 */
export const pinReference = (root: string, rn: string): { path: string; commit: string; url: string } | { skipped: string } | null => {
  if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return { skipped: "the native project isn't a git repository" };
  if (git(root, ["ls-files", "--stage", "--", "reference/rn"])) return null;
  const commit = git(rn, ["rev-parse", "HEAD"]);
  const url = git(rn, ["remote", "get-url", "origin"]);
  if (!commit || !url) return { skipped: `${rn} isn't a git checkout with an origin remote: pin reference/rn yourself (git submodule add <url> reference/rn)` };
  if (git(root, ["config", "-f", ".gitmodules", "submodule.reference/rn.path", "reference/rn"]) === null) return { skipped: "couldn't write .gitmodules" };
  git(root, ["config", "-f", ".gitmodules", "submodule.reference/rn.url", url]);
  git(root, ["add", ".gitmodules"]);
  if (git(root, ["update-index", "--add", "--cacheinfo", `160000,${commit},reference/rn`]) === null) return { skipped: "couldn't stage reference/rn" };
  // An empty folder, as an uninitialized submodule has: without it git sees the pin as deleted.
  mkdirSync(join(root, "reference/rn"), { recursive: true });
  return { path: "reference/rn", commit, url };
};

/** Whether a dotted config key holds a value. */
const configured = (config: Record<string, any>, key: string) => key.split(".").reduce<any>((value, part) => value?.[part], config) !== undefined;
