# Agents: which AI runs each step

rn2native doesn't call a model itself. Each step of a port (plan, write tests, implement, review,
judge screenshots, settle an escalation) is a **skill** in `skills/`, run by an agent CLI you
already use: Claude Code, Codex, Cursor, opencode, Grok, pi with any OpenRouter model, or any
other agent that takes a prompt on its command line.

`.rn2native/agents.json` decides who runs what:

- `skills` maps each skill to a **role**;
- `roles` give each role a **tier** (how capable a model it needs), a **tool set** (`write`: read,
  edit, run commands; `read-only`: read and search) and optionally its own **adapter** (agent CLI);
- `default_adapter` is the adapter of a role that names none;
- `tiers` maps an adapter's tiers to models, where its own choice isn't wanted;
- `adapters` declares agent CLIs that aren't built in.

A project's file names only what it changes: it's merged over `defaults/agents.json`, role by role.
The defaults set each role's tier and tool set, and name no agent and no model.

## Which agent

rn2native has no favorite. A role runs on:

1. its own `adapter`, if it names one;
2. else the project's `default_adapter` (`rn2native start` asks and writes it);
3. else the agent CLI rn2native was started from: ask Codex to run the port, and Codex runs it;
4. else the only built-in agent CLI installed.

With none of these, the run stops with `BLOCKED agent-unset` and asks you to choose.

## Tiers, not model versions

Model versions change too often to write down, so roles name a tier, and each agent picks the model
for it by its own version-free names:

| Tier | Roles | Claude Code | Codex | Cursor, opencode, Grok | pi, command adapters |
|---|---|---|---|---|---|
| `strong` | planning, tests, high-risk review, the panel's proposer | its default model | its default model, high reasoning effort | the model the CLI is set up with | `tiers` |
| `balanced` | implementing, reviewing, vision, a panel voter, the panel's writer | `sonnet` | its default model, medium effort | the same | `tiers` |
| `fast` | the second panel voter | `haiku` | its default model, low effort | the same | `tiers` |

The agent's default model is the one its maker recommends now, or the one you set it up with, so it
moves on with each release without anyone editing a config. To give Cursor, opencode or Grok
different models per tier, map them in `tiers`. pi and command adapters have no default, so a
project names their models once:

```json
{ "schema": "rn2native-agents/2", "default_adapter": "pi",
  "tiers": { "pi": { "strong": "openrouter/<vendor>/<model>", "balanced": "…", "fast": "…" } } }
```

To pin one role to an exact model anyway, give it a `model`: `"roles": { "worker": { "model": "<model id>" } }`.

## Built-in adapters

| Adapter | Agent | Pays with | Read-only enforced by | Install |
|---|---|---|---|---|
| `claude` | Claude Code, `claude -p` | A Claude subscription (Pro, Max, Team, Enterprise) or an Anthropic API key | Its tool list: Read, Grep and Glob only | `npm install -g @anthropic-ai/claude-code`, then run `claude` once to sign in |
| `codex` | OpenAI Codex, `codex exec` | A ChatGPT plan or an OpenAI API key | Its sandbox (`read-only`) | `brew install codex` or `npm install -g @openai/codex`, then `codex login` |
| `cursor` | Cursor CLI, `cursor-agent -p` | A Cursor plan | Edits need `--force`, which read-only roles don't get; and the after-run check | Cursor's CLI docs, then `cursor-agent login` |
| `opencode` | opencode, `opencode run`, on any provider it's set up for (`provider/model`) | That provider's account | The after-run check | opencode's docs, then `opencode auth login` |
| `grok` | Grok Build CLI, `grok -p` | An xAI account | Tools need `--always-approve`, which read-only roles don't get; and the after-run check | xAI's Grok Build docs |
| `pi` | pi, any model on OpenRouter (`openrouter/<vendor>/<model>`) | An OpenRouter key (`OPENROUTER_API_KEY`) | Its tool list (`read,grep,find,ls`) | See pi's own docs; models are named as OpenRouter lists them |

How each one gets the skill:

- **`claude`** gets the skill as an appended system prompt and the task as the prompt.
- **`codex`** has no system-prompt flag, so the prompt is the skill followed by the task.
- **`pi`** loads the skill and invokes it by name.
- **`cursor`**, **`opencode`** and **`grok`** get the skill followed by the task as the prompt.

Attached screenshots, which the vision role compares, go to each agent its own way:

- **`claude`:** listed as files to read.
- **`codex`:** passed as `--image`.
- **`pi`:** passed as `@file`.
- **`cursor`**, **`opencode`** and **`grok`:** listed as file paths in the prompt; their CLIs
  document no image input, so give the `vision` role to Claude Code, Codex or pi when you can.

`rn2native doctor` checks that the CLI of every adapter your roles use is installed.

## Any other agent: a command adapter

Declare it under `adapters` with a command template, give it a model for each tier the roles on it
use, and name it in a role:

```json
{
  "schema": "rn2native-agents/2",
  "default_adapter": "claude",
  "adapters": {
    "gemini": {
      "command": ["gemini", "--model", "{model}", "--prompt", "{task}"],
      "enforcement": "none"
    }
  },
  "tiers": {
    "gemini": { "balanced": "<a Gemini model>" }
  },
  "roles": {
    "reviewer": { "adapter": "gemini" }
  }
}
```

Placeholders:

| Placeholder | Becomes |
|---|---|
| `{model}` | The role's model: its pinned `model`, else the adapter's model for its tier in `tiers` |
| `{tier}` | The role's tier: `strong`, `balanced` or `fast` |
| `{task}` | The skill's text, then the task: for agents without a way to load a skill |
| `{prompt}` | The task alone |
| `{skill}`, `{skill_dir}`, `{skill_file}` | The skill's name, its directory, its `SKILL.md` |
| `{tools}` | The adapter's `tools` entry for the role's tool set (`"tools": {"write": "…", "read-only": "…"}`) |
| `{dir}` | The run's evidence folder, for session files and transcripts |
| `{attachments}` | Attached files, space-separated; an argument that is exactly `{attachments...}` becomes one argument per file, `{@attachments...}` one `@file` argument per file |

`enforcement` says how the agent keeps a read-only role from writing: `tools` (a tool list),
`sandbox` (an OS sandbox) or `none`.

These examples are starting points. Check the flags against your CLI's `--help`, because agent
CLIs change them between releases.

| Agent | Command template |
|---|---|
| Gemini CLI | `["gemini", "--model", "{model}", "--prompt", "{task}"]` |

## Read-only is always checked

Whatever the adapter enforces itself, `rn2native agent run` records the worktree's state (its
`HEAD` and every changed or untracked file outside `evidence/`) before a read-only role runs, and
compares it afterwards. A run that changed anything fails with `read-only-violated` and lists what
changed. So an adapter with `"enforcement": "none"` can still serve the reviewer and panel roles
safely: a review that writes is caught, not trusted.

## The roles

| Role | Skills | Tools | Tier | Wants |
|---|---|---|---|---|
| `worker` | implement, scaffold, device, visual | write | balanced | A fast, capable coding model |
| `reasoner` | plan, tests, harvest | write | strong | The strongest planner you have |
| `reviewer` | review | read-only | balanced | A different model from `worker`, so it doesn't share its blind spots |
| `reviewer-high-risk` | review of high-risk changes | read-only | strong | The strongest model |
| `vision` | vision (screenshot comparison) | read-only | balanced | A model with image input |
| `panel-proposer`, `panel-voter-a`, `panel-voter-b`, `panel-writer` | panel (settles an escalation) | read-only; the writer writes | strong (proposer), balanced (voter a, writer), fast (voter b) | Voters from different vendors where you can: the panel's value is independent opinions |

## Examples

`examples/agents/` has complete configs:

| File | Setup |
|---|---|
| `claude.json` | Claude Code for every role |
| `codex.json` | Codex for every role |
| `openrouter-pi.json` | pi with OpenRouter models: the mix the first production port used |
| `mixed.json` | Claude writes, Codex reviews and votes, an OpenRouter model votes too, and a Gemini command adapter is declared |

Copy one to `.rn2native/agents.json`, and fill in any `<placeholder>` models.

## Older configs

A `rn2native-agents/1` file, which has one `harness.command` template for every role, still works.
Its template becomes a command adapter named `harness` and runs exactly as written.
