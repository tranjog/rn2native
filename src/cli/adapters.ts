// Agent adapters: how `rn2native agent run` starts a worker for a role, whatever agent runs it.
//
// A role in .rn2native/agents.json names an adapter, a model and a tool set ("write" or
// "read-only"). Built in:
//
// - claude: Claude Code (`claude -p`), on the user's Claude subscription or API key. The skill goes
//   in as an appended system prompt; `--tools` limits a read-only role to Read, Grep and Glob.
// - codex: OpenAI Codex (`codex exec`), on a ChatGPT plan or API key. No system-prompt flag, so the
//   skill leads the prompt; the sandbox (`read-only` or `workspace-write`) enforces the tool set.
// - pi: the pi harness, which reaches any OpenRouter model (`openrouter/<vendor>/<model>`). Loads the
//   skill itself and limits tools with `--tools`.
//
// Any other agent CLI (Cursor's `cursor-agent`, a Grok CLI, opencode, Gemini CLI, …) is a command
// adapter declared in agents.json "adapters": a command template with {placeholders}, the tool
// list it passes per tool set, and whether it enforces read-only itself. docs/agents.md has
// examples. Read-only is checked after every run whatever the adapter (agent.ts): a run that
// changed the worktree fails `read-only-violated`.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { UsageError } from "./result.ts";

export type ToolSet = "write" | "read-only";

/** How an adapter keeps a read-only role from writing: by limiting its tools, by an OS sandbox, or not at all (the after-run check alone). */
export type Enforcement = "tools" | "sandbox" | "none";

/**
 * How capable a role's model must be, without naming one: each adapter picks the model for a tier
 * itself (tierModel), so no model version is written anywhere and none goes stale.
 */
export type Tier = "strong" | "balanced" | "fast";
export const TIERS: readonly Tier[] = ["strong", "balanced", "fast"];

export type AdapterInput = {
  /** The model to ask for, or "" for the agent CLI's own default model. */
  model: string;
  tier: Tier;
  /** The skill's name and its directory (holding SKILL.md). */
  skill: string;
  skillDir: string;
  toolSet: ToolSet;
  prompt: string;
  /** The run's evidence folder (absolute): transcripts and session files go here. */
  dir: string;
  /** Files sent with the prompt (screenshots for the vision role). */
  attachments: string[];
};

export type Adapter = {
  name: string;
  enforcement: Enforcement;
  /** Who serves the model, for the run's record. */
  provider: (model: string) => string;
  command: (input: AdapterInput) => string[];
};

/** A command adapter from agents.json "adapters". */
export type CommandAdapterConfig = {
  command: string[];
  /** The value of {tools} per tool set. */
  tools?: Partial<Record<ToolSet, string>>;
  enforcement?: Enforcement;
  /** The model's provider for the record; by default the part of the model before the first "/". */
  provider?: string;
};

const skillText = (input: AdapterInput) => readFileSync(join(input.skillDir, "SKILL.md"), "utf8");

/** The task as a model without a skill mechanism gets it: the skill, then the task, then the attached files. */
export const inlinePrompt = (input: AdapterInput, withSkill: boolean): string =>
  [
    ...(withSkill ? [`Follow this skill (skills/${input.skill}/SKILL.md in rn2native, whose relative links are under ${input.skillDir}):`, "", skillText(input), "", "---", ""] : []),
    input.prompt,
    ...(input.attachments.length ? ["", "Attached files (read them):", ...input.attachments.map((a) => `- ${a}`)] : []),
  ].join("\n");

const firstSegment = (model: string) => model.split("/")[0] ?? model;

export const CLAUDE_TOOLS: Record<ToolSet, string> = { write: "Read,Grep,Glob,Edit,Write,Bash", "read-only": "Read,Grep,Glob" };

export const PI_TOOLS: Record<ToolSet, string> = { write: "read,bash,edit,write", "read-only": "read,grep,find,ls" };

/**
 * A tier's model on a built-in adapter, by the CLI's own version-free names: "" is the CLI's default
 * model, the one its maker recommends now. Strong is that default; the cheaper tiers use a smaller
 * model where the CLI has an alias for one (Claude Code's sonnet and haiku), else the default at a
 * lower effort (Codex). pi has no default model: a project maps its tiers (agents.json "tiers").
 */
export const BUILT_IN_TIERS: Record<string, Partial<Record<Tier, string>>> = {
  claude: { strong: "", balanced: "sonnet", fast: "haiku" },
  codex: { strong: "", balanced: "", fast: "" },
  // The model each CLI is set up with, for every tier; a project maps tiers to models when it wants them apart.
  cursor: { strong: "", balanced: "", fast: "" },
  opencode: { strong: "", balanced: "", fast: "" },
  grok: { strong: "", balanced: "", fast: "" },
};

/** Codex's reasoning effort for each tier. */
export const CODEX_EFFORT: Record<Tier, string> = { strong: "high", balanced: "medium", fast: "low" };

export const BUILT_IN: Record<string, Adapter> = {
  claude: {
    name: "claude",
    enforcement: "tools",
    provider: () => "anthropic",
    command: (input) => [
      "claude",
      "-p",
      ...(input.model ? ["--model", input.model] : []),
      "--tools",
      CLAUDE_TOOLS[input.toolSet],
      // Unattended: the tool list is the limit, so nothing waits on a permission prompt.
      "--permission-mode",
      input.toolSet === "write" ? "bypassPermissions" : "dontAsk",
      "--append-system-prompt",
      skillText(input),
      "--output-format",
      "text",
      inlinePrompt(input, false),
    ],
  },
  codex: {
    name: "codex",
    enforcement: "sandbox",
    provider: () => "openai",
    command: (input) => [
      "codex",
      "exec",
      ...(input.model ? ["--model", input.model] : []),
      // The tier as reasoning effort, on whichever model runs.
      "-c",
      `model_reasoning_effort="${CODEX_EFFORT[input.tier]}"`,
      "--sandbox",
      input.toolSet === "write" ? "workspace-write" : "read-only",
      "--skip-git-repo-check",
      "--output-last-message",
      join(input.dir, "last-message.txt"),
      ...input.attachments.filter((a) => /\.(png|jpe?g|webp|gif)$/i.test(a)).flatMap((a) => ["--image", a]),
      inlinePrompt(input, true),
    ],
  },
  // Cursor's CLI. In print mode it only proposes edits unless given --force, so a read-only role runs
  // without it. It has no documented image input: attachments are listed as paths in the prompt.
  cursor: {
    name: "cursor",
    enforcement: "none",
    provider: () => "cursor",
    command: (input) => [
      "cursor-agent",
      "-p",
      ...(input.toolSet === "write" ? ["--force"] : []),
      ...(input.model ? ["--model", input.model] : []),
      "--output-format",
      "text",
      inlinePrompt(input, true),
    ],
  },
  // opencode, on any provider it's set up for (models are `provider/model`). Its read-only agents
  // can't be picked from the command line, so read-only rests on rn2native's after-run check.
  opencode: {
    name: "opencode",
    enforcement: "none",
    provider: firstSegment,
    command: (input) => ["opencode", "run", ...(input.model ? ["--model", input.model] : []), inlinePrompt(input, true)],
  },
  // xAI's Grok Build CLI. --always-approve lets a write role edit and run commands; a read-only role
  // runs without it.
  grok: {
    name: "grok",
    enforcement: "none",
    provider: () => "xai",
    command: (input) => [
      "grok",
      "-p",
      inlinePrompt(input, true),
      ...(input.model ? ["--model", input.model] : []),
      ...(input.toolSet === "write" ? ["--always-approve"] : []),
      "--output-format",
      "plain",
      "--no-auto-update",
    ],
  },
  pi: {
    name: "pi",
    enforcement: "tools",
    provider: firstSegment,
    command: (input) => [
      "pi",
      "--model",
      input.model,
      "--skill",
      input.skillDir,
      "--no-skills",
      "--no-extensions",
      "--no-mcp",
      "--tools",
      PI_TOOLS[input.toolSet],
      "--session-dir",
      input.dir,
      "--print",
      "--",
      // pi sends `@file` arguments with the prompt, images included.
      ...input.attachments.map((a) => `@${a}`),
      // pi only lists a loaded skill: invoking it by name makes the model read it.
      `/skill:${input.skill} ${input.prompt}`,
    ],
  },
};

/**
 * A command adapter: each `{key}` in the template is replaced by model, prompt (the task alone),
 * task (the skill, then the task: for agents without a skill flag), skill (its name), skill_dir,
 * skill_file, tools (the tool list for the role's set), dir and attachments (space-separated). An
 * element that is exactly `{attachments...}` expands to one argument per file, and `{@attachments...}`
 * to one `@<file>` argument per file (pi's and opencode's way of attaching).
 */
export const commandAdapter = (name: string, config: CommandAdapterConfig): Adapter => {
  if (!Array.isArray(config.command) || !config.command.length) throw new UsageError(`adapter ${name} in agents.json has no "command"`);
  return {
    name,
    enforcement: config.enforcement ?? "none",
    provider: (model) => config.provider ?? firstSegment(model),
    command: (input) => {
      const values: Record<string, string> = {
        model: input.model,
        tier: input.tier,
        prompt: inlinePrompt({ ...input, attachments: [] }, false),
        task: inlinePrompt({ ...input, attachments: [] }, true),
        skill: input.skill,
        skill_dir: input.skillDir,
        skill_file: join(input.skillDir, "SKILL.md"),
        tools: config.tools?.[input.toolSet] ?? "",
        dir: input.dir,
        attachments: input.attachments.join(" "),
      };
      return config.command.flatMap((part) =>
        part === "{attachments...}"
          ? input.attachments
          : part === "{@attachments...}"
            ? input.attachments.map((a) => `@${a}`)
            : [part.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole)],
      );
    },
  };
};

export const adapterFor = (name: string, custom: Record<string, CommandAdapterConfig> = {}): Adapter => {
  if (custom[name]) return commandAdapter(name, custom[name]);
  const builtIn = BUILT_IN[name];
  if (!builtIn) throw new UsageError(`unknown adapter ${name}: use ${Object.keys(BUILT_IN).join(", ")}, or declare it in agents.json "adapters"`);
  return builtIn;
};
