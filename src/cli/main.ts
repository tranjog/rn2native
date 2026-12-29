// rn2native: the single entry point for agents and people (docs/tooling-contract.md).
// Prints exactly one rn2native-result/1 object on stdout and exits with its status code.

import { AppUnset } from "../app.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentRun } from "./agent.ts";
import { visualRun } from "./visual.ts";
import { appCommand, probe } from "./app.ts";
import { checkpoint } from "./checkpoint.ts";
import { ci } from "./ci.ts";
import { start } from "./start.ts";
import { evidence } from "./commit.ts";
import { decision } from "./decision.ts";
import { device } from "./device.ts";
import { doctor } from "./doctor.ts";
import { feature, scaffold } from "./feature.ts";
import { finding } from "./finding.ts";
import { flowCommand } from "./flow.ts";
import { gate } from "./gate.ts";
import { logCommand } from "./handoff.ts";
import { harness } from "./harness.ts";
import { init } from "./init.ts";
import { newProject } from "./new.ts";
import { plan } from "./plan.ts";
import { escalate, pr } from "./pr.ts";
import { reference } from "./reference.ts";
import { runCommand } from "./run.ts";
import { configCommand } from "./secrets.ts";
import { status } from "./status.ts";
import { storage } from "./storage.ts";
import { type Result, Stop, UsageError, exitCode, result } from "./result.ts";
import { tests } from "./tests.ts";
import { TOOL } from "../home.ts";

type Handler = (args: string[]) => Result;

const COMMANDS: Record<string, Handler> = {
  doctor: () => doctor(),
  start,
  init: (args) => init(args),
  new: (args) => newProject(args),
  config: configCommand,
  storage,
  agent: (args) => {
    if (args[0] !== "run") throw new UsageError("rn2native agent run --skill <name> [--role <role>] --prompt <text>");
    return agentRun(args.slice(1));
  },
  scaffold,
  feature,
  plan,
  tests,
  checkpoint,
  device,
  app: appCommand,
  flow: flowCommand,
  probe,
  gate,
  reference,
  evidence,
  pr,
  ci,
  escalate,
  finding,
  status,
  decision,
  run: runCommand,
  harness: (args) => harness(args),
  visual: (args) => {
    if (args[0] !== "run") throw new UsageError("rn2native visual run <feature> <checkpoint> <ios|android>");
    return visualRun(args.slice(1));
  },
};

/** In the contract but not built yet (#6 builds them in the order the pilot needs). */
const PLANNED = ["upgrade", "nightly"];

/**
 * The contract's signatures for `rn2native <name> [<sub>]`, from tooling-contract.md's command table, for
 * `--help`. Read from the doc rather than running the command, which some run with no arguments.
 */
export const usageFor = (contract: string, name: string | undefined, sub: string | undefined): string[] => {
  const rows = contract.split("\n").flatMap((line) => {
    const m = /^\| `(rn2native [^`]+)`/.exec(line);
    return m ? [m[1].replace(/\\\|/g, "|")] : [];
  });
  const of = (prefix: string) => rows.filter((row) => row === prefix || row.startsWith(`${prefix} `));
  if (!name) return rows;
  const exact = sub ? of(`rn2native ${name} ${sub}`) : [];
  return exact.length ? exact : of(`rn2native ${name}`);
};

/** `--help` or `-h`: the command's usage, which runs nothing. */
export const isHelp = (argv: string[]) => argv.includes("--help") || argv.includes("-h");

export const main = (argv: string[]): { output: Result; exit: number } => {
  const [name, ...args] = argv;
  const command = [name, args[0]].filter((part) => part && !part.startsWith("-")).join(" ") || "rn2native";
  if (isHelp(argv)) {
    const sub = args.find((a) => !a.startsWith("-"));
    const usage = usageFor(readFileSync(join(TOOL, "docs/tooling-contract.md"), "utf8"), name?.startsWith("-") ? undefined : name, sub);
    const output = usage.length
      ? result(command, "PASS", [], { usage, contract: "docs/tooling-contract.md" })
      : result(command, "INVALID", [{ id: "usage", message: `no rn2native ${name} in docs/tooling-contract.md` }]);
    return { output, exit: exitCode(output) };
  }
  try {
    if (name && COMMANDS[name]) {
      const output = COMMANDS[name](args);
      return { output, exit: exitCode(output) };
    }
    if (name && PLANNED.includes(name)) {
      const output = result(command, "BLOCKED", [{ id: "not-implemented", message: `rn2native ${name} isn't implemented yet (#6)` }]);
      return { output, exit: exitCode(output) };
    }
    throw new UsageError(`usage: rn2native <${Object.keys(COMMANDS).join("|")}> … (docs/tooling-contract.md)`);
  } catch (error) {
    if (error instanceof UsageError) return { output: result(command, "INVALID", [{ id: "usage", message: error.message }]), exit: 64 };
    if (error instanceof Stop) {
      const output = result(command, error.status, [error.failure], error.data);
      return { output, exit: exitCode(output) };
    }
    if (error instanceof AppUnset) {
      const output = result(command, "BLOCKED", [{ id: "app-unset", message: error.message }]);
      return { output, exit: exitCode(output) };
    }
    const message = error instanceof Error ? error.message : String(error);
    const output = result(command, "INFRA", [{ id: "tool-error", message }]);
    return { output, exit: exitCode(output) };
  }
};

if (import.meta.main) {
  const { output, exit } = main(process.argv.slice(2));
  // Inside `rn2native agent run`, every command's result goes to the run's log (handoff.ts), except
  // a usage lookup: `escalate --help` would otherwise read as the skill escalating.
  if (!isHelp(process.argv.slice(2))) logCommand(output);
  // `start` at a terminal is for a person: its summary, not the JSON (agents and scripts get the JSON).
  const summary = output.command === "start" && process.stdout.isTTY ? (output.data as { summary?: string[] }).summary : undefined;
  console.log(summary ? summary.join("\n") : JSON.stringify(output, null, 2));
  process.exit(exit);
}
