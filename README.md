<img src="assets/logo/rn2native-rounded.svg" alt="rn2native logo" width="112">

# rn2native

Ports a React Native app to native SwiftUI (iOS) and Jetpack Compose (Android) with AI agents,
feature by feature and checkpoint by checkpoint. Every checkpoint is gated on parity with the
running RN app: locked tests, Maestro journeys compared against RN captures, visual and review gates.

> **Status: extracted, not yet generic.** This is the tooling that ported one production app,
> lifted out of that app's repository so it runs from outside the project. It still assumes that
> app's conventions in places (package names, the GraphQL/Apollo generators, the RN reference
> export). Making it work for any RN app, with any agent harness, is the next phase.

## Install

```sh
git clone git@github.com:tranjog/rn2native.git
npm ci --prefix rn2native
export PATH="$PWD/rn2native/bin:$PATH"   # or: (cd rn2native && npm link)
rn2native doctor
```

Requires Node 24+. Device and build commands also need Xcode, the Android SDK and Maestro
(`rn2native doctor` says what's missing).

## Use

Start by pointing rn2native at the RN app. From the native project's directory (an empty git
repository is fine):

```sh
rn2native init --rn ../my-rn-app
```

It reads the app's source and works out its ids, project kind, libraries and stack, then writes
`.rn2native/config.json` and `.rn2native/analysis.json`. Whatever it can't settle from the source,
it asks ([docs/init.md](docs/init.md)).

Run `rn2native` from anywhere inside the native project. The project is the nearest directory with
a `.rn2native/` folder, up to the git top level (else the top level itself), so a feature worktree
is its own project.

```sh
rn2native --help                    # every command, from docs/TOOLING_CONTRACT.md
rn2native status <feature>          # where a feature stands and the next step
rn2native run <feature>             # plan, test, port and gate a feature with agents
rn2native gen | lint | manifest     # helpers: code generation, lint, the parity manifest
```

## Project configuration (`.rn2native/`)

| File | What it holds | Default |
|---|---|---|
| `config.json` | The app's ids and packages, secret names, data layer (GraphQL, REST or both: [docs/data-layer.md](docs/data-layer.md)), the RN checkout, reference devices, timeouts and the WIP limit: [docs/configuration.md](docs/configuration.md) | none: required |
| `agents.json` | Which agent CLI (Claude Code, Codex, pi/OpenRouter or any other), model and tool set runs each role: [docs/agents.md](docs/agents.md) | `defaults/agents.json` (Claude Code) |
| `checks.json` | The local checks `rn2native ci` and the pre-push hook run | none: required for `ci` |
| `visual.json` | Visual gate masks and allowlist | `defaults/visual.json` |
| `agent-excludes` | RN paths agent worktrees never receive | none: required for worktrees |
| `strings.overrides.json` | Copy corrections for the strings generator | none: required for `gen` strings |
| `parity-ignore.json` | Reviewed exceptions for the parity comparison | `defaults/parity-ignore.json` |

`examples/myapp/.rn2native/` is a complete configuration. `project-kit/` holds the pre-push hook
and PR template a project copies in.

## Layout

| Path | What lives there |
|---|---|
| `bin/rn2native` | The entry point |
| `libexec/` | Helpers it dispatches to (`gen`, `lint`, `manifest`, `parity`, `scaffold`, `sync-reference`, `user-token`) |
| `src/cli/` | Commands (one rn2native-result/1 object per run) |
| `src/parity/` | Maestro runner, RN/native state and screen comparison, the parity manifest |
| `src/storage/` | The RN app's MMKV or AsyncStorage store on a device: read, written and detected without the app ([docs/storage.md](docs/storage.md)) |
| `src/generators/` | `shared/` → Swift and Kotlin (strings, tokens, assets, config, GraphQL) |
| `src/scaffolder/`, `templates/` | Feature module scaffolding |
| `src/linters/` | swift-format, SwiftLint, ktlint, Konsist, Android Lint, Periphery |
| `skills/` | The agent workflows (`SKILL.md`), started by `rn2native agent run` |
| `docs/` | The tooling contract and the parity evaluation design |
| `test/fixture-project/` | A synthetic project the tests run against |

## Develop

```sh
npm test
```
