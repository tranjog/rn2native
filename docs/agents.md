# Agents: which AI runs each step

rn2native doesn't call a model itself. Each step of a port (plan, write tests, implement, review,
judge screenshots, settle an escalation) is a **skill** in `skills/`, run by an agent CLI you
already use: Claude Code, Codex, pi with any OpenRouter model, or any other agent that takes a
prompt on its command line.

`.rn2native/agents.json` decides who runs what:

- `skills` maps each skill to a **role**;
- `roles` give each role an **adapter** (the agent CLI), a **model** and a **tool set**: `write`
  (read, edit, run commands) or `read-only` (read and search);
- `default_adapter` is the adapter of a role that names none;
- `adapters` declares agent CLIs that aren't built in.

Without a project file, `defaults/agents.json` applies: Claude Code for every role.

## Built-in adapters

| Adapter | Agent | Pays with | Read-only enforced by | Install |
|---|---|---|---|---|
| `claude` | Claude Code, `claude -p` | A Claude subscription (Pro, Max, Team, Enterprise) or an Anthropic API key | Its tool list: Read, Grep and Glob only | `npm install -g @anthropic-ai/claude-code`, then run `claude` once to sign in |
| `codex` | OpenAI Codex, `codex exec` | A ChatGPT plan or an OpenAI API key | Its sandbox (`read-only`) | `brew install codex` or `npm install -g @openai/codex`, then `codex login` |
| `pi` | pi, any model on OpenRouter (`openrouter/<vendor>/<model>`) | An OpenRouter key (`OPENROUTER_API_KEY`) | Its tool list (`read,grep,find,ls`) | See pi's own docs; models are named as OpenRouter lists them |

How each one gets the skill:

- **`claude`** gets the skill as an appended system prompt and the task as the prompt.
- **`codex`** has no system-prompt flag, so the prompt is the skill followed by the task.
- **`pi`** loads the skill and invokes it by name.

Attached screenshots, which the vision role compares, go to each agent its own way:

- **`claude`:** listed as files to read.
- **`codex`:** passed as `--image`.
- **`pi`:** passed as `@file`.

`rn2native doctor` checks that the CLI of every adapter your roles use is installed.

## Any other agent: a command adapter

Declare it under `adapters` with a command template, then name it in a role:

```json
{
  "schema": "rn2native-agents/2",
  "default_adapter": "claude",
  "adapters": {
    "cursor": {
      "command": ["cursor-agent", "-p", "--model", "{model}", "--output-format", "text", "{task}"],
      "enforcement": "none"
    }
  },
  "roles": {
    "reviewer": { "adapter": "cursor", "model": "<a model your Cursor plan offers>", "tools": "read-only" }
  }
}
```

Placeholders:

| Placeholder | Becomes |
|---|---|
| `{model}` | The role's model |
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
| Cursor | `["cursor-agent", "-p", "--model", "{model}", "--output-format", "text", "{task}"]` |
| opencode (any provider it supports, OpenRouter included) | `["opencode", "run", "--model", "{model}", "{task}", "{attachments...}"]` |
| A Grok CLI | `["grok", "--model", "{model}", "--prompt", "{task}"]` |
| Gemini CLI | `["gemini", "--model", "{model}", "--prompt", "{task}"]` |

## Read-only is always checked

Whatever the adapter enforces itself, `rn2native agent run` records the worktree's state (its
`HEAD` and every changed or untracked file outside `evidence/`) before a read-only role runs, and
compares it afterwards. A run that changed anything fails with `read-only-violated` and lists what
changed. So an adapter with `"enforcement": "none"` can still serve the reviewer and panel roles
safely: a review that writes is caught, not trusted.

## The roles

| Role | Skills | Tools | Wants |
|---|---|---|---|
| `worker` | implement, scaffold, device, visual | write | A fast, capable coding model |
| `reasoner` | plan, tests, harvest | write | The strongest planner you have |
| `reviewer` | review | read-only | A different model from `worker`, so it doesn't share its blind spots |
| `reviewer-high-risk` | review of high-risk changes | read-only | The strongest model |
| `vision` | vision (screenshot comparison) | read-only | A model with image input |
| `panel-proposer`, `panel-voter-a`, `panel-voter-b`, `panel-writer` | panel (settles an escalation) | read-only; the writer writes | Voters from different vendors where you can: the panel's value is independent opinions |

## Examples

`examples/agents/` has complete configs:

| File | Setup |
|---|---|
| `claude.json` | Claude Code for every role (the default) |
| `codex.json` | Codex for every role; fill in the models your plan offers |
| `openrouter-pi.json` | pi with OpenRouter models: the mix the first production port used |
| `mixed.json` | Claude writes, Codex reviews and votes, an OpenRouter model votes too, and a Cursor command adapter is declared |

Copy one to `.rn2native/agents.json` and adjust the models.

## Older configs

A `rn2native-agents/1` file, which has one `harness.command` template for every role, still works.
Its template becomes a command adapter named `harness` and runs exactly as written.
