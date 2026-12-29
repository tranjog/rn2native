# Concepts

How rn2native ports an app, and the words its commands and results use. The exact behavior of each
command is in [TOOLING_CONTRACT.md](TOOLING_CONTRACT.md); the parity design behind the gates is in
[PARITY_EVALUATION.md](PARITY_EVALUATION.md).

## The spec is the running RN app

rn2native ports what the React Native app does, not what someone remembers it doing. The RN source
is pinned as a submodule at `reference/rn`, and the RN app is built from that commit and run on a
simulator and an emulator beside the native app. Every claim a port makes is checked against one of
the two: a plan line cites the RN code it describes, and a journey compares what the native app
does with what the RN app did on the same steps.

## Features and the parity manifest

A **feature** is one RN screen, or a few screens that only make sense together, such as a list and
its filter. `docs/parity-manifest.yaml` lists them, drafted by `rn2native manifest draft` from the
RN app's navigation. For each feature it names:

- its **states**: what the screen can show, such as `loading`, `empty` or `signed-out`;
- its **flows**: Maestro journeys through it, shared by the RN app and both native apps;
- its **status** on each platform: `pending`, `in-progress`, `accepted` once its PR merges, or `retired`.

A feature is ported once, on iOS and Android, in its own branch (`feature/<feature>`) and worktree
(`.worktrees/<feature>`).

## The pipeline

`rn2native run <feature>` takes a feature from nothing to a pull request. Each step is a **skill** run
by an agent CLI ([agents.md](agents.md)). rn2native runs the gates and records the evidence:

| Step | What happens | Skill |
|---|---|---|
| plan | The feature is split into checkpoints, each line citing RN code | `port-plan` |
| scaffold | The feature's module, on both platforms | `port-scaffold` |
| tests | The checkpoint's unit tests and Maestro flow, written to fail first, then locked | `port-tests` |
| reference | The RN app runs the flow, and its screens, state and requests are captured | none (rn2native) |
| port | The native code, driven through the gates until they pass | `port-implement` |
| pr | The local checks, then the branch is pushed and the PR opened | none (rn2native) |

Steps run per **checkpoint** and per platform: tests, reference and port for the first checkpoint on
iOS, then on Android, then the next checkpoint.

## Checkpoints and the plan

`plans/<feature>.md` divides the feature into **checkpoints**: small slices that each add one visible
piece, such as a skeleton, a list's cards, or pull-to-refresh. Each checkpoint has lines of a few kinds:

- `behavior` and `edge`: what the user sees and can do, each citing the RN line it comes from
  (`reference/rn/...:<line>`), usually with the quoted code;
- `state`: a manifest state the checkpoint shows;
- `decision`: a bug in the RN app and what the port does about it (below);
- `writes`: the files the checkpoint may change outside its own module, such as a design-system
  component it adds.

`rn2native plan check` validates the plan, has a reviewer read each line against the code it cites,
and records the plan's hash. A later change to the plan is visible to the gates.

## Locked tests

Before a checkpoint is ported, its tests are written against a stub and must fail there. Then
`rn2native tests lock` records each test file's hash in `plans/<feature>.lock`. The porting agent
can't change them: the integrity gate fails if a locked file changes. When a locked test is wrong,
the agent escalates; the owner, or the session orchestrating the run, fixes it and runs
`rn2native tests relock` with a reason, which the PR lists.

## Gates

`rn2native gate` runs five gates in order and stops at the first that fails:

| Gate | What it checks |
|---|---|
| `integrity` | The plan's hash, the locked tests, protected paths, lint and the build |
| `behavior` | The unit tests |
| `journey` | The Maestro flow on a device: screens, app state, network requests and stored data, compared with the RN capture |
| `visual` | Screenshots compared with the RN app's by a vision reviewer (report-only unless the project makes it blocking) |
| `review` | Reviewers read the diff for architecture and for parity with the plan and the RN code |

A checkpoint is committed only after every gate passes. When an agent keeps failing for the same
reasons, rn2native stops it with `no_progress`, so it escalates instead of looping.

## Bug decisions

The RN app has bugs, and a port that copies them faithfully is not always what the owner wants. When
the planner finds one (a value that can't be right, a crash, text that shows `&amp;`), it writes a
`decision` line: `fix` (the port does the right thing) or `keep` (the port matches RN). Decisions
never stop the work: the port builds what the plan proposes, and the decisions wait in
`pending_decisions[]` for the owner, who approves each with `rn2native decision approve` from a
terminal. A review finding that names a decision fails the gate even when minor: the owner approved
the whole fix.

## Escalations and the panel

A porting agent that can't go on **escalates** with a reason: a locked test is wrong
(`protected-change`), the RN behavior is ambiguous (`reference-unclear`), a reviewer's finding is
disputed (`review-dispute`), and others. rn2native records it, and opens a draft PR when the
project has a remote.

Most escalations don't need the owner. For `protected-change`, `architecture`, `reference-unclear`,
`review-dispute` and `bug-parity`, `rn2native run` puts the escalation to a **panel**: several agents
propose and vote on options (relock a test, change the plan, port another way), and the winning
**choice** is applied, recorded in `plans/<feature>.choices`, and listed in the PR for the owner to
confirm. Other reasons (`high-risk`, `no-progress`, `infra`), and an escalation where every option
needs the owner's own action, stop the run with a message saying what's needed.

## The PR and follow-ups

`rn2native pr open` sets the feature `accepted` in the manifest, runs the local checks (unless the
project runs them on GitHub Actions only: [`ci`](configuration.md#ci-where-the-checks-run)), pushes
and opens the PR. Its body holds the plan, the decisions, the panel's choices, the gates' results and the
notes reviewers left. Only the owner merges.

A problem found after merging goes in an issue. `rn2native pr feedback <pr> --issue <n>` turns it into
a repair checkpoint at the end of the plan, and `rn2native run` ports it as a follow-up PR that closes
the issue.

## Holds

`rn2native run` won't start a feature that would only make work for later:

- `entry-unported`: the way into the feature crosses a screen another feature hasn't ported yet;
- `shared-pending`: another feature's unmerged branch changes shared code, such as the design
  system, that this feature's plan would otherwise duplicate.

Each message names the feature to port or merge first.

## Hooks

Some steps depend on how the app works: how the test account signs in without the sign-in screens,
and which stored keys a journey compares. `rn2native init` writes a first version of each hook from
the RN source, for the owner to review ([hooks.md](hooks.md)).
