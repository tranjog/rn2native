# Architecture

How rn2native's own code is organized, for people and agents changing it. What a port does, step by
step, is in [concepts.md](concepts.md). Each command's exact behavior is in the
[tooling contract](TOOLING_CONTRACT.md).

## Two roots

rn2native always works between two directories (`src/home.ts`):

- **`TOOL`** is where rn2native is installed: this repository, or the npm package. It holds the
  code, skills, templates, skeleton and defaults, and is never written to.
- **`ROOT`** is the native project being ported: the nearest directory with a `.rn2native/` folder,
  up to the git top level. A feature's worktree has its own `.rn2native/`, so it is a project too.

Everything rn2native writes goes into `ROOT`:

| Path in the project | What it is | Written by |
|---|---|---|
| `.rn2native/` | Configuration, the analysis and the hooks ([configuration.md](configuration.md)) | `init`, then the owner |
| `reference/rn` | The RN app, pinned as a submodule: the spec | `init`, `git submodule` |
| `shared/` | What both native apps use: copy, design tokens, assets, config, test IDs, Maestro flows | `sync-reference`, then the agents (flows) |
| `ios/`, `android/` | The native projects | `new`, `scaffold`, the agents |
| `docs/parity-manifest.yaml` | The features, their states and flows, and each one's status | `manifest draft`, `pr open` |
| `plans/<feature>.*` | The plan, its lock (hashes of the plan and the locked tests), decisions and panel choices | the agents and rn2native |
| `evidence/` | Each run's logs, captures and results; only summaries are committed | every command |
| `.worktrees/<feature>` | One worktree per feature, on `feature/<feature>` | `plan start` |

## One command, one result

`bin/rn2native` is a small shell script. It finds Node and the dependencies, then runs
`src/cli/main.ts`, or one of the `libexec/` helpers for `gen`, `lint`, `manifest`, `parity`,
`scaffold` and `sync-reference`.

`main.ts` maps each command name to a function that takes its arguments and returns a `Result`
(`src/cli/result.ts`). The result is printed as one `rn2native-result/1` JSON object on stdout:

- `status`: `PASS`, `FAIL`, `INVALID`, `INFRA` or `BLOCKED`, which is also the exit code (0–4);
- `failures[]`: each with an `id` and a `message`, and where there is one, a `file`, `line` or
  `artifact`;
- `data`: the command's own output;
- `artifacts`: where the logs went.

Code deep in a command stops it by throwing `Stop(status, failure)`. `main.ts` turns that into the
result, and a `UsageError` into exit 64. Logs never go to stdout: agents parse it.

`--help` reads the command table in `TOOLING_CONTRACT.md`, so the contract and the help can't drift
apart. A new command needs a row there.

## The modules

```mermaid
flowchart TB
    analyze["src/analyze<br/>reads the RN source"] --> generators["src/generators<br/>shared/, Swift, Kotlin"]
    analyze --> scaffolder["src/scaffolder + skeleton/ + templates/<br/>native projects, feature modules"]
    cli["src/cli<br/>commands, pipeline, gates, agents"] --> analyze
    cli --> generators
    cli --> scaffolder
    cli --> parity["src/parity<br/>flows, probe, comparators"]
    cli --> linters["src/linters"]
    parity --> storage["src/storage<br/>MMKV, AsyncStorage on a device"]
    cli -- "agent run" --> skills["skills/<br/>one SKILL.md per step"]
```

| Module | What it does |
|---|---|
| `src/analyze/` | `rn2native init`'s analysis. It parses the RN source with Babel and never runs it: `project.ts` (Expo or bare, monorepo), `identity.ts` (ids, scheme), `navigation.ts` (routes, launch screens, test IDs), `libraries.ts` (each dependency, against `defaults/rn-libraries.json`), `stack.ts` (stores, data layer, sign-in), `content.ts` (theme, assets, copy), `values.ts` (evaluates constant modules without importing them). `scaffold.ts` writes the hooks and the RN probe from what it found. |
| `src/generators/` | `shared/` from the RN source (`strings.ts`, `tokens.ts`, `assets.ts`, `config.ts`, `testIds.ts`, `constants.ts`), then Swift and Kotlin from `shared/` (`platform/`). `--check` fails when committed output is stale. |
| `src/scaffolder/`, `templates/`, `skeleton/` | `skeleton/` is the iOS and Android projects `rn2native new` copies, with placeholders filled from the app's identity. `templates/feature` is a feature module on both platforms, which `scaffold apply` creates. |
| `src/parity/` | Runs a shared Maestro flow checkpoint by checkpoint (`run.ts`, `segment.ts`), captures the probe at each one (`probe.ts`, `screen.ts`), and compares RN with native: state, network trace, stored data (`compare.ts`, `network.ts`). `manifest.ts` checks the parity manifest. `mutate.ts` seeds deliberate bugs to prove a comparator catches them. |
| `src/storage/` | Reads and writes the RN app's MMKV or AsyncStorage files on a simulator or emulator, without the app, to dump and seed state. |
| `src/linters/` | `rn2native lint`: swift-format, SwiftLint, ktlint, Konsist, Android Lint, Periphery. |
| `src/cli/` | Every command. Grouped by job below. |

### `src/cli/` by job

| Job | Files |
|---|---|
| Setup | `start.ts` (the guided setup, running the others), `init.ts`, `new.ts`, `doctor.ts`, `secrets.ts`, `ci-setup.ts` |
| Devices and apps | `device.ts`, `app.ts`, `signin.ts`, `flow.ts`, `maestro.ts`, `storage.ts`, `host.ts` |
| The pipeline | `status.ts` reads where a feature stands from its branch; `run.ts` takes the next step until the PR. The steps: `plan.ts` (and `planreview.ts`), `feature.ts` (scaffold), `tests.ts` (and `testreview.ts`), `reference.ts` and `rnref.ts` (RN captures), `checkpoint.ts`, `gate.ts`, `commit.ts`, `pr.ts` |
| The gates | `gate.ts` runs them in order: integrity (in `gate.ts`, with `lock.ts`), behavior, `journey.ts`, `visual.ts`, `review.ts` |
| Holds | `entry.ts` (the way in isn't ported yet), `shared-hold.ts` (another branch changes shared code) |
| Agents | `agent.ts` starts a worker for a skill, `adapters.ts` turns a role into an agent CLI's command line, `handoff.ts` records what the worker reported, `panel.ts` settles escalations |
| The owner's | `decision.ts`, `finding.ts`, `feedback.ts`, `harvest.ts`: each needs a terminal or acts on the owner's PR comments |
| Plumbing | `util.ts` (`run` with bounded waits, args), `watchdog.ts`, `worktree.ts`, `repolock.ts`, `gh.ts`, `account.ts` (test account and redaction), `result.ts` |

## Agents and skills

rn2native never calls a model itself. Each step an agent does is a skill in `skills/<name>/SKILL.md`:

| Skill | Step |
|---|---|
| `port-plan` | Write the feature's plan, citing RN code |
| `port-scaffold` | Fill in the feature module |
| `port-tests` | Write a checkpoint's failing tests and Maestro flow |
| `port-implement` | Port the checkpoint until the gates pass |
| `port-review` | Review the diff for architecture and parity (read-only) |
| `port-vision`, `port-visual` | Compare screenshots with the RN app's |
| `port-panel` | Propose and vote on an escalation's options |
| `port-device` | Boot, build, install and run flows on simulators and emulators, and recover them |
| `port-harvest` | Turn a merged PR's review comments into edits to the standing rules (AGENTS.md, architecture docs, lint rules, skills) |

`rn2native agent run --skill <name>` picks the role from `.rn2native/agents.json`, starts that
role's agent CLI with the skill and the task, and waits for it with a wall-clock limit and a stall
check. A worker reports back through rn2native commands (`escalate`, `finding answer`), which write
to the run's evidence. rn2native, not the worker, decides whether a checkpoint passed.

## Principles the code keeps

- **Detect, don't assume.** Nothing names a particular app, library version or folder layout. What
  the analysis can't settle becomes a question in `init`'s result, never a guess. Library knowledge
  lives in data (`defaults/rn-libraries.json`), not in code.
- **Every wait is bounded.** External commands go through `run()` in `util.ts`, with a timeout. Long
  ones go through `watchdog.ts`, which counts wall-clock time, keeps the Mac awake and stops a
  command whose output stops changing.
- **State lives in git, not in memory.** `rn2native status` reads a feature's progress from its
  branch, its plan, its lock and its evidence. A run can stop anywhere and resume.
- **Agents can't move the goalposts.** The plan's hash and the locked tests are recorded in
  `plans/<feature>.lock`. The integrity gate fails when a locked file, another feature's code or a
  protected path changes (`PROTECTED` in `gate.ts`: configuration, the manifest, lint settings,
  hooks, CI).
- **Secrets stay out.** The test account's values go to Maestro and nowhere else. Logs and PR bodies
  are redacted (`account.ts`), and prompts that hold them are refused.
- **The owner's actions stay the owner's.** Approving decisions and rejecting findings need a real
  terminal. Only `pr open`, `escalate` and `ci --update-pr` write to GitHub, and nothing merges.

## Changing rn2native

| To add | Touch |
|---|---|
| A command | A function in `src/cli/`, its entry in `COMMANDS` in `main.ts`, its row in `TOOLING_CONTRACT.md`, and a test |
| Knowledge of an RN library | `defaults/rn-libraries.json`; code in `src/analyze/` only for a new kind of fact |
| An agent CLI | An adapter in `adapters.ts`, or a command adapter in the project's `agents.json` ([agents.md](agents.md)) |
| An agent step | A skill in `skills/`, mapped to a role in `defaults/agents.json` |
| A native convention | `skeleton/` for new projects, `templates/feature` for new features; the architecture rules in `skeleton/common/docs/` with their SwiftLint and Konsist checks |

Tests sit beside the code (`*.test.ts`) and run with `npm test`. They use `node:test` against
synthetic fixtures, never a real app:

- `test/fixture-project/`: a native project, the working directory of every test;
- `test/rn-apps/`: small RN apps of different shapes (bare, Expo, monorepo, local sign-in, splash
  screen) for the analysis.

The code is TypeScript that Node runs directly, with no build step. Only the npm package compiles it,
when packing (`scripts/compile.ts`), because Node won't strip types under `node_modules`.
