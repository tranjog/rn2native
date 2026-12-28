---
name: port-implement
description: Implement one approved native checkpoint on iOS or Android and drive it through the parity gates. Use to port, implement or repair a checkpoint.
---
Input: `<feature> <checkpoint> <ios|android> [device]`

1. If no device is given, run `rn2native device list --platform <platform>` and use the first `available` entry.
2. Run `rn2native checkpoint start <feature> <checkpoint> <platform> --device <id>`. On non-zero exit, stop and report it. Work in `data.worktree`.
3. Read only `data.read`. Edit only `data.write`. Implement only this checkpoint. Apply every entry in `data.feedback`. Before writing a view or helper, look for one in DesignSystem or Core and use it if it fits. Build what the plan's `writes` lines place in DesignSystem or Core there, as a component that takes its content and state as parameters and holds nothing specific to this feature.
4. Run `rn2native gate <feature> <checkpoint> <platform> --through behavior`. Repair from `failures[]` and repeat until it passes. When a layout test is off by a few points, an accessibility test can't find or tell apart an element, or a flow taps the wrong one, read [platform-notes.md](platform-notes.md) beside this skill (it isn't a project file, so `data.read` doesn't list it). Open `artifacts` only if `failures[]` is insufficient. To inspect behavior, run `rn2native feature drive <feature> --platform <platform> --actions <json>`. To see the screen, run `rn2native feature render <feature> --platform <platform> [--states <json>]` and open `data.images`; a state needs only the fields it changes. What only the device shows (video playback, system bars, a layout the host render can't reach) needs the journey: run the gate `--through journey` and open `artifacts`' `journey/<flow>/<NN-Screen>/screen.png`. Keep the full gate (step 5) for when it looks right: its review costs minutes each time.
5. Run `rn2native gate <feature> <checkpoint> <platform>`.
6. Handle the result, then return to step 4 after any code change:
   - `FAIL` with gate `integrity` or `behavior`: return to step 4.
   - `FAIL` with `test-timeout`: the feature's tests ran past their time limit. Run each suite on its own (`--filter`) to find the slow or hung one. If your change made a test of yours slow, fix it. If a locked test is the slow one, escalate `protected-change`, naming the test and why it's slow; don't work around it in the code.
   - `FAIL` with gate `journey`: repair from `failures[]`. A `state-diff` in `content`, `progress` or `selection` means the feature hasn't reported what RN's stores hold: report it through `environment.parity` (`ParityReport`) where RN's screen loads it.
   - `FAIL` with gate `review`: fix each `finding` in the code. If the reference, the plan or native's own design already settles a finding, don't write code for it: run `rn2native finding answer <run_id> <finding_id> --note "<one line, at most 300 characters>" --ref <path:line>`, citing the line that settles it, then rerun step 5. The next review reads the answer. A `disputed-finding` (the reviewer restated it after your answer): escalate `review-dispute`. A finding with `needs`: escalate `protected-change`. `data.review.noted` (minor findings, and later reviews' findings outside the changes) doesn't fail the gate; leave them for the owner.
   - `INVALID` with gate `review`: escalate `infra`.
   - `INFRA`: follow `../port-device/SKILL.md`, then rerun step 5.
   - `BLOCKED` with `unknown-app`, `app-mismatch` or `device-unavailable`: follow `../port-device/SKILL.md` with another device, then return to step 2 with it.
   - `BLOCKED` otherwise (such as `reference-uncaptured`, which `rn2native run` captures before running you again): stop and report it.
7. On `PASS`, run `rn2native checkpoint commit <run_id>` before anything else; a later change needs a new gate. On `BLOCKED` with `gate-stale`, return to step 5. A checkpoint that is already committed gets a repair commit (`data.repair: true`): the way to land a fix to it, such as a review note acted on afterwards. If `data.next_checkpoint` is `null`, run `rn2native pr open <run_id>`; `BLOCKED` with `other-platform-pending` means this platform is done. `FAIL` with `check-failed` means the local checks (`rn2native ci`) failed; each failure names its log. Report the result and stop. Never merge a PR or push to `main`. Never run `git push`, `git commit` or `git stash` yourself: `rn2native` commits and pushes (`checkpoint commit`, `escalate`, `pr open`), and the worktree's uncommitted work is the next run's.

## Stop

Before escalating because a file is outside this checkpoint, read every `writes` line in `plans/<feature>.md`: a grant on any checkpoint's line covers the whole feature, whatever its reason says. A granted file is yours to change; build there and don't escalate.

Run `rn2native escalate <run_id> --reason <code> --note "<one line, at most 300 characters>"`, then stop:

- `reference-unclear`: behavior is unspecified or evidence conflicts
- `bug-parity`: a reference defect has no `decision` line in the plan
- `protected-change`: needs a plan, test, normalizer, allowlist, manifest or generated-file change
- `architecture`: needs a dependency or shared foundation change that no `writes` line grants
- `high-risk`: needs an auth, purchase identity or durable-data decision the plan does not record
- `review-dispute`: a finding conflicts with the reference, the plan or another finding, or the reviewer restated it after your answer
- `infra`: `INFRA` remains after `port-device`
- `no-progress`: `data.no_progress` is `true`
