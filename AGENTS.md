# rn2native

For agents working on rn2native itself: the tool that ports a React Native app to SwiftUI and
Jetpack Compose. To drive a port, work in the native project instead: its `AGENTS.md`, made by
`rn2native new` from [skeleton/common/AGENTS.md](skeleton/common/AGENTS.md), says how.

Read [docs/concepts.md](docs/concepts.md) first, then the part of
[docs/tooling-contract.md](docs/tooling-contract.md) for the command you change.

## Commands

| To | Run |
|---|---|
| Run every test | `npm test` |
| Run one test file | `cd test/fixture-project && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test ../../src/<path>.test.ts` |
| See every command | `bin/rn2native --help` |
| Check the machine | `bin/rn2native doctor` |
| Pack the npm package | `npm pack` (compiles `src/` to `.js` beside each file, then removes them: `scripts/compile.ts`) |

Tests run from `test/fixture-project`, a synthetic native project. `test/rn-apps/` holds small
synthetic RN apps for `init`'s analysis; add one when a new app shape needs covering.

## Rules

- **Generic.** rn2native must work on any RN app, whatever its libraries and names. Detect what an
  app does from its source; never hardcode one app's names, paths or keys. Fixtures and examples are
  synthetic.
- **The contract is the spec.** Each command prints one `rn2native-result/1` object (`status`,
  `failures[]`, `data`) and exits by its status. A change to what a command does changes its row in
  `docs/tooling-contract.md` in the same commit.
- **Skills are prompts.** `skills/<skill>/SKILL.md` tells the agents what to do; keep each in step
  with the commands it calls. A skill never asks an agent to do what rn2native refuses it.
- **Tests come with the change.** A behavior change has a test; a bug fix has one that failed before.
- **The skeleton and templates are other projects' code.** `skeleton/` and `templates/` become the
  native projects' files: their docs speak to those projects' agents, and their lint rules hold
  every port.
- Never commit tokens, passwords, real accounts or real photos, in code, fixtures or evidence.

## Layout

[docs/architecture.md](docs/architecture.md) explains how the code is organized and what lives where.
