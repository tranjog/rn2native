// rn2native start [--rn <path>] [--answer <id>=<value> ...] [--no-input]
//
// The guided setup: from an empty folder to the first feature to port. It works out which setup
// steps are already done, runs the next ones (the same commands the manual setup runs: git init,
// init, the reference checkout, sync-reference, ci setup, new, manifest draft), and asks only what
// it can't work out itself.
//
// - In a terminal it asks each question there and carries on.
// - Otherwise (an agent, a script, --no-input) it stops with BLOCKED and `data.questions`: the agent
//   asks the operator, then runs it again with `--answer <id>=<value>`. `data.guide` tells it how.
//
// Running it again is always safe: a step that's done is skipped.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { CONFIG_DIR, tool } from "../home.ts";
import { nextReachable } from "./entry.ts";
import { AGENT_LABELS, BUILT_IN_AGENTS, installedAgents, launchedFrom } from "./harnesses.ts";
import { loadManifest } from "./manifest.ts";
import { type Failure, type Result, UsageError, result } from "./result.ts";
import { run } from "./util.ts";

export type Question = {
  id: string;
  prompt: string;
  kind: "path" | "text" | "choice" | "confirm";
  options?: Array<{ value: string; label: string }>;
  default?: string;
  /** A config key the answer is written to (.rn2native/config.json), for init's questions. */
  key?: string;
};

export type Step = { id: string; title: string; status: "done" | "ran" | "blocked" | "failed" | "pending"; detail?: string };

/** What start needs to know about the folder: which steps are done. */
export type State = {
  repo: boolean;
  /** init has run and has nothing left to ask. */
  initDone: boolean;
  /** The RN app's path, from the config (init records it). */
  rnPath: string | null;
  pinned: boolean;
  checkedOut: boolean;
  synced: boolean;
  ci: string | null;
  /** The project has chosen its agents (.rn2native/agents.json). */
  agents: boolean;
  native: boolean;
  manifest: boolean;
};

/** The setup steps, in order. `done` reads the state; the runner does the rest. */
export const STEPS: Array<{ id: string; title: string; done: (s: State) => boolean }> = [
  { id: "repo", title: "A git repository for the native app", done: (s) => s.repo },
  { id: "init", title: "Analyze the RN app (rn2native init)", done: (s) => s.initDone },
  { id: "reference", title: "Check out the pinned RN source (reference/rn)", done: (s) => s.checkedOut },
  { id: "sync", title: "Generate shared/ from it (rn2native sync-reference)", done: (s) => s.synced },
  { id: "ci", title: "Choose where checks run (rn2native ci setup)", done: (s) => s.ci !== null },
  { id: "agents", title: "Choose the agents that port and review (.rn2native/agents.json)", done: (s) => s.agents },
  { id: "new", title: "Create the SwiftUI and Compose projects (rn2native new)", done: (s) => s.native },
  { id: "manifest", title: "List the features to port (rn2native manifest draft)", done: (s) => s.manifest },
];

export const GUIDE = [
  "You're guiding the operator through setting up an rn2native port, step by step.",
  "When status is BLOCKED, ask the operator each of data.questions in your own words, with its options and default.",
  "Never guess an answer: paths, ids and choices are the operator's. Then run the command in data.answer_with with their answers.",
  "When a step fails, show the operator its message; fix it only when they agree, then run rn2native start again.",
  "When status is PASS, setup is done: offer to run data.next, which ports the first feature with agents.",
  "The agent questions list the agent CLIs installed here; the one you're running in is the default.",
].join(" ");

const CI_QUESTION: Question = {
  id: "ci",
  prompt: "Where should the checks (lint, generated code, builds) run?",
  kind: "choice",
  options: [
    { value: "local", label: "On this Mac, in a pre-push hook" },
    { value: "github", label: "On GitHub Actions, on each pull request" },
    { value: "both", label: "Both" },
  ],
  default: "local",
};

const readJson = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

const git = (root: string, args: string[]) => {
  const out = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : null;
};

/** start's own record of the steps it ran, kept in the git directory like ci's records: local, never committed. */
const progressFile = (root: string): string | null => {
  const dir = git(root, ["rev-parse", "--git-common-dir"]);
  return dir ? join(resolve(root, dir), "rn2native", "start.json") : null;
};

/** The commit reference/rn is pinned at, from the index. */
const pinnedCommit = (root: string): string => git(root, ["ls-files", "--stage", "--", "reference/rn"])?.split(/\s+/)[1] ?? "";

export const readState = (root: string): State => {
  const config = readJson(join(root, CONFIG_DIR, "config.json")) ?? {};
  const file = progressFile(root);
  const progress = (file && readJson(file)) ?? {};
  const rn = config.rn_checkout ? resolve(root, config.rn_checkout) : null;
  return {
    repo: git(root, ["rev-parse", "--is-inside-work-tree"]) === "true",
    initDone: progress.init === "PASS" && existsSync(join(root, CONFIG_DIR, "analysis.json")),
    rnPath: rn,
    pinned: Boolean(git(root, ["ls-files", "--stage", "--", "reference/rn"])),
    checkedOut: existsSync(join(root, "reference/rn/.git")),
    synced: existsSync(join(root, "shared/test-ids/test-ids.json")),
    ci: typeof config.ci === "string" ? config.ci : null,
    agents: existsSync(join(root, CONFIG_DIR, "agents.json")),
    // ios/ or android/, unless start's own `new` failed part-way (it writes the files before generating code).
    native: (existsSync(join(root, "ios")) || existsSync(join(root, "android"))) && progress.new !== "FAIL",
    manifest: existsSync(join(root, "docs/parity-manifest.yaml")),
  };
};

/** Sets a dotted key in the project's config; a value that parses as JSON is stored as JSON. */
export const setConfig = (root: string, key: string, raw: string) => {
  const path = join(root, CONFIG_DIR, "config.json");
  const config = readJson(path) ?? {};
  let value: unknown = raw;
  try {
    value = JSON.parse(raw);
  } catch {}
  const parts = key.split(".");
  let node = config;
  for (const part of parts.slice(0, -1)) node = node[part] ??= {};
  node[parts.at(-1)!] = value;
  mkdirSync(join(root, CONFIG_DIR), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
};

const recordProgress = (root: string, step: string, status: string) => {
  const path = progressFile(root);
  if (!path) return;
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...(readJson(path) ?? {}), [step]: status }, null, 2)}\n`);
};

/** `--answer id=value` (repeatable) and `--rn <path>`, as answers by question id. */
export const parseStartArgs = (args: string[]) => {
  const answers: Record<string, string> = {};
  let input = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-input") input = false;
    else if (arg === "--rn" && args[i + 1] !== undefined) answers.rn = args[++i];
    else if (arg === "--answer" && args[i + 1]?.includes("=")) {
      const pair = args[++i];
      answers[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
    } else throw new UsageError("rn2native start [--rn <path>] [--answer <id>=<value> ...] [--no-input]");
  }
  return { answers, input };
};

/** Asks one question at the terminal (/dev/tty, with readline editing and path completion). Null when there's no terminal. */
const askAtTerminal = (question: Question): string | null => {
  const lines = [`\n${question.prompt}`];
  question.options?.forEach((option, i) => lines.push(`  ${i + 1}) ${option.value}: ${option.label}`));
  const hint = question.default ? ` [${question.default}]` : "";
  const read = spawnSync("bash", ["-c", 'IFS= read -r -e -p "$1" answer </dev/tty && printf %s "$answer"', "ask", `${lines.join("\n")}\n> `.replace(/\n> $/, `\n${hint ? `${hint.trim()} ` : ""}> `)], {
    stdio: ["inherit", "pipe", "inherit"],
    encoding: "utf8",
  });
  if (read.status !== 0) return null;
  const answer = read.stdout.trim() || question.default || "";
  const byNumber = question.options?.[Number(answer) - 1]?.value;
  return byNumber ?? answer;
};

/** Validates an answer; a message when it can't be used. */
export const checkAnswer = (question: Question, answer: string, cwd: string): string | null => {
  if (!answer) return "an answer is needed";
  if (question.kind === "choice" && !question.options!.some((o) => o.value === answer)) return `one of ${question.options!.map((o) => o.value).join(", ")}`;
  if (question.kind === "confirm" && !/^(y|yes|n|no)$/i.test(answer)) return "yes or no";
  if (question.kind === "path" && !existsSync(resolve(cwd, answer))) return `${answer} doesn't exist`;
  return null;
};

type Runner = (command: string, args: string[], cwd: string) => { status: number | null; stdout: string; stderr: string };
const defaultRunner: Runner = (command, args, cwd) => run(command, args, { cwd, timeoutMinutes: 60 });

const parsed = (out: { stdout: string }): Result | null => {
  try {
    return JSON.parse(out.stdout) as Result;
  } catch {
    return null;
  }
};

const tail = (out: { stdout: string; stderr: string }) => `${out.stderr}\n${out.stdout}`.trim().split("\n").slice(-5).join("\n");

/**
 * Runs the setup from `cwd` until it's done or needs an answer. `ask` answers a question at the
 * terminal (null: no terminal, so the question goes into the result).
 */
/** What start asks the machine, replaceable in tests. */
export type StartDeps = { installed?: () => string[]; launcher?: () => string | null };

/** The roles a review agent takes over: the reviews and one panel voter, so the panel hears a second agent too. */
export const REVIEW_ROLES = ["reviewer", "reviewer-high-risk", "panel-voter-a"];

export const startIn = (
  cwd: string,
  given: Record<string, string>,
  ask: ((q: Question) => string | null) | null,
  runner: Runner = defaultRunner,
  log: (line: string) => void = () => {},
  deps: StartDeps = {},
): Result => {
  const answers = { ...given };
  const steps: Step[] = [];
  const failures: Failure[] = [];
  let root = git(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
  const rn2native = (args: string[]) => runner(tool("rn2native"), args, root);

  /** The answer to a question: given, asked at the terminal, or null (it goes into the result). */
  const pending: Question[] = [];
  const answer = (question: Question): string | null => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const value = answers[question.id] ?? (ask ? ask(question) : null);
      if (value === null) break;
      const problem = checkAnswer(question, value, cwd);
      if (!problem) return value;
      delete answers[question.id];
      if (!ask) {
        failures.push({ id: "bad-answer", message: `${question.id}: ${problem}` });
        break;
      }
      log(`  ${problem}`);
    }
    pending.push(question);
    return null;
  };
  const finish = (status: Result["status"]) => {
    const state = readState(root);
    for (const step of STEPS) if (!steps.some((s) => s.id === step.id)) steps.push({ id: step.id, title: step.title, status: step.done(state) ? "done" : "pending" });
    steps.sort((a, b) => STEPS.findIndex((s) => s.id === a.id) - STEPS.findIndex((s) => s.id === b.id));
    let next: string | null = null;
    if (status === "PASS") {
      const manifest = loadManifest(root);
      const first = nextReachable(root, manifest, "ios") ?? manifest.features.find((f) => Object.values(f.status ?? {}).some((s) => s === "pending"))?.feature ?? null;
      next = first ? `rn2native run ${first}` : null;
    }
    const questions = status === "BLOCKED" ? pending : [];
    const answerWith = questions.length ? `rn2native start ${questions.map((q) => `--answer ${q.id}=<${q.kind === "choice" ? q.options!.map((o) => o.value).join("|") : q.kind === "confirm" ? "yes|no" : q.id}>`).join(" ")}` : null;
    // At a terminal each step was printed as it ran; the summary then only needs the ending.
    const summary = [
      ...(ask ? steps.filter((s) => s.status === "failed" || s.status === "blocked") : steps).map((s) => `${{ done: "✓", ran: "✓", blocked: "?", failed: "✗", pending: "·" }[s.status]} ${s.title}${s.detail ? `: ${s.detail}` : ""}`),
      ...failures.map((f) => `\n${f.message}`),
      ...(next ? [`\nSetup is done. Port the first feature with agents:\n  ${next}`] : []),
      ...(answerWith ? [`\nAnswer, then run again:\n  ${answerWith}`] : []),
    ];
    return result("start", status, failures, { steps, questions, answer_with: answerWith, next, guide: GUIDE, summary });
  };
  const ran = (id: string, detail?: string) => {
    const step = STEPS.find((s) => s.id === id)!;
    steps.push({ id, title: step.title, status: "ran", ...(detail ? { detail } : {}) });
    log(`✓ ${step.title}${detail ? `: ${detail}` : ""}`);
  };
  const failed = (id: string, message: string, status: Result["status"] = "FAIL") => {
    const step = STEPS.find((s) => s.id === id)!;
    steps.push({ id, title: step.title, status: "failed" });
    failures.push({ id: `${id}-failed`, message });
    return finish(status);
  };
  const blocked = (id: string) => {
    const step = STEPS.find((s) => s.id === id)!;
    steps.push({ id, title: step.title, status: "blocked" });
    return finish(failures.length ? "INVALID" : "BLOCKED");
  };

  // 1. A git repository: the native app's own.
  if (!readState(root).repo) {
    const create = answer({ id: "git-init", prompt: `${cwd} isn't a git repository. Create one here for the native app?`, kind: "confirm", default: "yes" });
    if (create === null) return blocked("repo");
    if (/^n/i.test(create)) return failed("repo", "rn2native needs a git repository for the native app: run rn2native start in one");
    const out = runner("git", ["init", "-q"], cwd);
    if (out.status !== 0) return failed("repo", `git init failed: ${tail(out)}`, "INFRA");
    root = cwd;
    ran("repo");
  }

  // 2. init: analyze the RN app; its questions are config keys.
  for (let round = 0; !readState(root).initDone && round < 5; round++) {
    const state = readState(root);
    let rn = state.rnPath;
    if (!rn) {
      const path = answer({ id: "rn", prompt: "Where's the React Native app? (its folder: the one with package.json)", kind: "path" });
      if (path === null) return blocked("init");
      rn = resolve(cwd, path);
    }
    const out = rn2native(["init", "--rn", isAbsolute(rn) ? relative(root, rn) || "." : rn]);
    const res = parsed(out);
    if (!res) return failed("init", `rn2native init failed: ${tail(out)}`, "INFRA");
    if (res.status === "PASS") {
      recordProgress(root, "init", "PASS");
      const data = res.data as { kind?: string; reference?: { skipped?: string } | null };
      ran("init", [data.kind, data.reference && "skipped" in data.reference ? data.reference.skipped : null].filter(Boolean).join("; "));
      break;
    }
    if (res.status !== "BLOCKED") return failed("init", res.failures.map((f) => f.message).join("\n"), res.status);
    recordProgress(root, "init", "BLOCKED");
    // Each open question names the config key that settles it.
    let answered = 0;
    for (const failure of res.failures) {
      const key = (failure.key as string | undefined) ?? /\(set ([\w.-]+)\)$/.exec(failure.message)?.[1];
      if (!key || key.startsWith("--")) return failed("init", failure.message, "BLOCKED");
      const suggested = failure.suggested as string | undefined;
      const value = answer({ id: failure.id, prompt: `${failure.message.replace(/ \(set [\w.-]+( to .*)?\)$/, "")}${key === "launch" ? " (a JSON object)" : ""}`, kind: "text", key, ...(suggested ? { default: suggested } : {}) });
      if (value === null) continue;
      setConfig(root, key, value);
      answered++;
    }
    if (pending.length || !answered) return blocked("init");
  }
  if (!readState(root).initDone) return blocked("init");

  // 3. The RN source at the pinned commit.
  if (!readState(root).checkedOut) {
    if (!readState(root).pinned) return failed("reference", "reference/rn isn't pinned: the RN app needs to be a git checkout with an origin remote, or pin it yourself (git submodule add <url> reference/rn), then run rn2native start again", "BLOCKED");
    log("… checking out reference/rn");
    let out = runner("git", ["submodule", "update", "--init", "reference/rn"], root);
    // The origin can't be reached from here (a private repository without credentials, an old one
    // since moved), but the RN app is on disk: check the pinned commit out from that copy. Only this
    // clone's .git/config points at it; .gitmodules keeps the origin for everyone else.
    const local = readState(root).rnPath;
    let from = "";
    if (out.status !== 0 && local && runner("git", ["-C", local, "cat-file", "-e", `${pinnedCommit(root)}^{commit}`], root).status === 0) {
      log(`… the RN app's origin can't be reached; checking reference/rn out from ${local}`);
      runner("git", ["config", "submodule.reference/rn.url", local], root);
      out = runner("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "reference/rn"], root);
      from = `from the local copy at ${relative(root, local) || "."}`;
    }
    if (out.status !== 0) return failed("reference", `git submodule update --init reference/rn failed (is the pinned commit pushed to the RN app's origin?): ${tail(out)}`, "INFRA");
    ran("reference", from || undefined);
  }

  // 4. shared/, generated from the RN source.
  if (!readState(root).synced) {
    log("… generating shared/ (rn2native sync-reference)");
    const out = runner(tool("sync-reference"), [], root);
    if (out.status !== 0) return failed("sync", `rn2native sync-reference failed: ${tail(out)}`);
    ran("sync");
  }

  // 5. Where the checks run.
  if (!readState(root).ci) {
    const mode = answer(CI_QUESTION);
    if (mode === null) return blocked("ci");
    const res = parsed(rn2native(["ci", "setup", "--mode", mode]));
    if (res?.status !== "PASS") return failed("ci", res?.failures.map((f) => f.message).join("\n") ?? "rn2native ci setup failed", res?.status ?? "INFRA");
    ran("ci", mode);
  }

  // 6. The agents: whichever CLIs are installed; the one start was launched from is the default.
  if (!readState(root).agents) {
    const installed = (deps.installed ?? installedAgents)();
    if (!installed.length) return failed("agents", `no agent CLI found (${BUILT_IN_AGENTS.join(", ")}): install one (docs/agents.md), or declare your own in .rn2native/agents.json, then run rn2native start again`, "BLOCKED");
    const launcher = (deps.launcher ?? launchedFrom)();
    const options = installed.map((value) => ({ value, label: AGENT_LABELS[value] ?? value }));
    const preferred = launcher && installed.includes(launcher) ? launcher : installed[0];
    const agent =
      installed.length === 1 ? installed[0] : answer({ id: "agent", prompt: "Which agent should plan and port the app?", kind: "choice", options, default: preferred });
    if (agent === null) return blocked("agents");
    const review =
      installed.length === 1
        ? agent
        : answer({
            id: "review-agent",
            prompt: "Which agent should review the port? A different one catches mistakes the porting agent would miss, if you have an account for it.",
            kind: "choice",
            options,
            default: agent,
          });
    if (review === null) return blocked("agents");
    // pi has no default model: it needs one named (any OpenRouter model, `pi --list-models`).
    let piModel: string | null = null;
    if (agent === "pi" || review === "pi") {
      piModel = answer({ id: "pi-model", prompt: "Which model should pi use? (provider/model, as `pi --list-models` lists them)", kind: "text" });
      if (piModel === null) return blocked("agents");
    }
    const agents = {
      schema: "rn2native-agents/2",
      default_adapter: agent,
      ...(review !== agent ? { roles: Object.fromEntries(REVIEW_ROLES.map((role) => [role, { adapter: review }])) } : {}),
      ...(piModel ? { tiers: { pi: { strong: piModel, balanced: piModel, fast: piModel } } } : {}),
    };
    mkdirSync(join(root, CONFIG_DIR), { recursive: true });
    writeFileSync(join(root, CONFIG_DIR, "agents.json"), `${JSON.stringify(agents, null, 2)}\n`);
    ran("agents", review === agent ? agent : `${agent}, reviews by ${review}`);
  }

  // 7. The native projects.
  if (!readState(root).native) {
    log("… creating ios/ and android/ (rn2native new)");
    const res = parsed(rn2native(["new"]));
    recordProgress(root, "new", res?.status === "PASS" ? "PASS" : "FAIL");
    if (res?.status !== "PASS") return failed("new", res?.failures.map((f) => f.message).join("\n") ?? "rn2native new failed", res?.status ?? "INFRA");
    ran("new");
  }

  // 8. The parity manifest: the features to port.
  if (!readState(root).manifest) {
    const out = runner(tool("manifest"), ["draft", "--write"], root);
    if (out.status !== 0 || !readState(root).manifest) return failed("manifest", `rn2native manifest draft --write failed: ${tail(out)}`);
    ran("manifest");
  }
  return finish("PASS");
};

export const start = (args: string[]): Result => {
  const { answers, input } = parseStartArgs(args);
  const terminal = input && process.stdin.isTTY && process.stderr.isTTY;
  return startIn(process.cwd(), answers, terminal ? askAtTerminal : null, defaultRunner, terminal ? (line) => process.stderr.write(`${line}\n`) : () => {});
};
