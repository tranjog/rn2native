# __AppName__ native apps

SwiftUI (`ios/`) and Jetpack Compose (`android/`) ports of the React Native app in `reference/rn/`,
made with rn2native. Both apps have the same screens, test IDs and behavior; the data they share is
in `shared/`, generated from the RN app.

`rn2native --help` lists every command; `rn2native doctor` checks the machine.

## Rules

- The running RN app and its source are the spec. Fix reference bugs by default: propose each as a `decision` line in the feature's plan, which the owner approves (`rn2native decision approve`, into `plans/<feature>.decisions`). Do not redesign or add features.
- Use `rn2native` for builds, devices, gates and evidence. Do not call `xcodebuild`, `gradle`, `simctl`, `adb` or `maestro` directly.
  - The RN reference's E2E builds come from `rn2native` too (`rn2native app build --platform <p> --app rn --variant e2e`), built from the RN checkout (`rn_checkout` in `.rn2native/config.json`) at the commit `reference/rn` pins. `rn2native run` builds, installs and captures on the RN reference devices (`rn_reference_devices`) itself.
- `shared/` holds data only. Change the RN app, re-pin and run `rn2native sync-reference`; never hand-edit generated files.
- Do not edit `reference/rn/`, `.rn2native/`, `docs/parity-manifest.yaml`, `plans/*.lock`, `plans/*.decisions`, `plans/*.choices` or CI configuration during feature work.
- Warnings are errors on both platforms. Lint with `rn2native lint --changed`; `rn2native lint --fix` fixes formatting. `rn2native ci` runs the slow lint (`rn2native lint --slow`: Android Lint, SwiftLint's analyzer) on PRs. Never relax `.swift-format`, `.editorconfig`, `.swiftlint*.yml`, `android/lint.xml`, `mise.toml` or the warning settings.
- Code follows [docs/architecture-ios.md](docs/architecture-ios.md) and [docs/architecture-android.md](docs/architecture-android.md); [ios/AGENTS.md](ios/AGENTS.md) and [android/AGENTS.md](android/AGENTS.md) say where things are.
- On a feature branch, commit only through `rn2native` (`plan check`, `scaffold verify`, `tests lock`, `checkpoint commit`, `escalate`, `pr open`). Never write a `Port-` trailer yourself; when `rn2native` can't commit something you need, escalate.
- Never commit or send to a model: tokens, passwords, real accounts, real photos or raw user progress. Do not read `.env`.

## Workflows

`rn2native run <feature>` runs each step with the skill for it, from rn2native's `skills/`:

| Task | Skill |
|---|---|
| Create a feature module | `port-scaffold` |
| Plan a feature's checkpoints | `port-plan` |
| Write checkpoint tests | `port-tests` |
| Implement a checkpoint | `port-implement` |
| Run a simulator or emulator | `port-device` |
| Act on visual results | `port-visual` |
| Review from a packet | `port-review` |
| Settle an escalation as a panelist | `port-panel` |
| Propose rules from a merged PR's comments (`rn2native pr harvest`, owner-run) | `port-harvest` |

## Autonomy

- Do it yourself. Run every command, build, install and capture you can; never hand the owner a command an agent can run.
- Escalations a choice can settle don't stop the work: `rn2native run` puts them to a panel of agents and lists each choice in the PR for the owner to confirm. `high-risk` escalations, approving decisions and rejecting findings stay the owner's.
- Bug decisions don't stop the work. Build the plan's proposal, keep going, and collect the pending decisions for the owner (`rn2native status`, `rn2native run`'s result, the PR body).

Work through the gates on the feature branch `rn2native` returns, and open a PR when the feature's checkpoints are done (`rn2native pr open <run-id>`, with the run id of the last checkpoint committed). Only the owner merges PRs, approves decisions and rejects findings: never merge a PR, push to `main`, or run `rn2native finding reject` or `rn2native decision approve`.

## Driving `rn2native run`

When you run `rn2native run <feature>` for the owner, read its result, act on the stop, and run it
again. It resumes from the branch: committed checkpoints stay committed, and an agent's uncommitted
work stays in the worktree.

- **`agent-failed` with an empty message**: most often the agent CLI hit a usage limit. Wait, then run
  it again.
- **`INFRA`**: a device, a build tool or the network failed, not the code. Read the message, fix the
  cause (`rn2native doctor`, `rn2native device list`), and run it again.
- **A reference capture that keeps failing**: run the capture yourself (`rn2native reference capture
  <feature> <checkpoint> --device <id> --replace`) to see why. `app-unbuilt` on a simulator that is
  shut down only means it needs booting. A flow that taps the wrong element on the RN app is a flow
  problem: fix the flow, then `rn2native tests relock` the scope that owns it.
- **`rn2native tests relock`**: relock only the scope whose files you changed, and check that
  `data.changed` lists only those files. A relock records its reason in the PR; another scope's earlier
  change doesn't belong under it.
- **A stop that needs the owner** (`panel-owner-only`, a `high-risk` escalation, a decision to approve):
  tell the owner exactly what to do, in one message, with the full command.
- **A protected file changed on `main`**, such as a hook in `.rn2native/`: the integrity gate compares
  the feature branch with `origin/main` when the project has a remote, so the change must be pushed
  there before the run goes on.
