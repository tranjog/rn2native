---
name: mm-plan
description: Derive the ordered parity checkpoints for one feature from the frozen React Native reference. Use to plan a feature port or list its checkpoints, behaviors and edge cases.
---
Input: `<feature>`

1. Run `tooling/mm plan start <feature>`. On non-zero exit, stop and report it. Work in `data.worktree`.
2. Read `data.read`.
3. If source does not settle a behavior, observe the reference by following `../mm-device/SKILL.md` with `--app rn`, then run `tooling/mm probe pull --device <id> --app rn`.
4. Write `data.plan_path`, using only this format:

   ```markdown
   # <feature>

   ## <checkpoint: 2-6 lowercase words joined by hyphens>
   - behavior: <one line> | <reference/rn path:line> `<short excerpt of that line>`
   - edge: <one line> | <reference/rn path:line> `<short excerpt of that line>`
   - state: <manifest state id>
   - decision: <feature>-bug-<n> | fix or keep | <intended behavior, one line> | <reference/rn path:line>
   - covered: <earlier checkpoint> | <why its behavior is already built, one line>
   - writes: <path> [<path>…] | <why the port needs them, one line>
   - dedupes: <feature>-bug-<n> | <Operation>[, <Operation>…]
   - empty-is-absent: <feature>-bug-<n> | <Operation>.<variable>[, …]
   - differs: <feature>-bug-<n> | <state.path>[, …]
   ```

5. Before writing checkpoints, look for reuse. For each RN component the feature renders, search `reference/rn/app` for other screens that use it, and check whether DesignSystem or Core already has a counterpart. Plan to reuse an existing counterpart, not write a second one. For a component that other screens also use but has no counterpart yet, add a `writes` line granting its DesignSystem (or Core) files on each platform. In the line's reason, name the RN component and the screens that share it, so the first port builds it there instead of in the feature module.
6. Name the first checkpoint `skeleton`. Keep the second one deliberately small. Order the rest by dependency. Size each to one commit.
7. Write each `behavior` and `edge` line as something the user, the network trace or the probe's state can observe, not how RN's code does it (which stores it fills, which helpers run). Name a load only where the checkpoint shows or reports what it loads. Where a screen loads on mount (`useEffect(..., [])`), add an `edge`: the mount runs once per screen, and showing the screen again doesn't rerun it.
8. Do not write `feedback` lines; `tooling/mm pr feedback` adds them. Copy reference behavior, except defects. Copy each of `data.approved_decisions` into a `decision` line as it is (id and disposition); for each other defect, propose one with the next free id, defaulting to `fix`. The owner approves proposals. Do not redesign or add features. Put every entry of `data.states` under exactly one checkpoint. Where a checkpoint exists only for its state (an access level's journey) and earlier checkpoints already build all its behavior, add one `covered` line naming the checkpoint that built it. Where porting a checkpoint needs files outside the feature module (such as the app entry point, when the feature owns the launch route), add one `writes` line naming them, for each platform (`ios/…`, `android/…`), and why. When RN shares state between screens (a store another feature's tap sets and this screen reads), the line may name that feature's main source files; never its tests or snapshots. Where a `fix` decision is that RN sends a request more often than it should, add a `dedupes` line naming that decision and the operations, so the journey compares them as sent once. Where a `fix` decision is that native sends `""` for a variable RN leaves out of a request, add an `empty-is-absent` line naming that decision and `<Operation>.<variable>`. Where a `fix` decision changes what the probe reports from RN's (a state field the journey compares, such as `playback.videoPaused`), add a `differs` line naming that decision and those fields, so the journey compares every other field.
9. Run `tooling/mm plan check <feature>`. Repair from `failures[]` until it passes. `plan-finding` failures come from a reviewer who read each line against the code it cites: correct the line from the finding's `fix`, or its citation. `BLOCKED` with `plan-review` means the second review still found problems: report them and stop. Unapproved decisions don't stop the plan: report `data.pending_decisions` for the owner, with `data.approve_all`, the one command that approves them all as proposed. Never edit `plans/<feature>.decisions`.
10. Report `data.plan_path` and stop.

## Stop

Run `tooling/mm escalate <run_id> --reason <code> --note "<one line, at most 300 characters>"`, then stop:

- `bug-parity`: the correct behavior is unclear, or a fix changes access, billing, session or stored-data behavior
- `reference-unclear`: source and observed behavior conflict, or neither settles it
- `protected-change`: the manifest needs a change
- `no-progress`: `data.no_progress` is `true`
