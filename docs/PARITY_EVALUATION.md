# Agent-driven parity evaluation — design

**Goal:** a repeatable way to prove that native iOS and native Android each behave like the RN reference, at checkpoint granularity, with evidence an engineer can review in minutes. Agents generate and judge evidence. **Deterministic scripts own the gates, and humans own acceptance.**

Modelled on Shopify's Helix gates and Tardis checkpoints [plan §3.1], adapted to a small team, a 47-screen app, and an app with no analytics SDK.

## 1. Principles

1. **The reference is the spec.** Parity is measured against the running RN app plus its source, not against prose specs. Recorded bug-fix decisions are the only exceptions.
2. **Build the evaluator first.** The harness must pass on RN (RN vs RN) and catch seeded regressions before any native code is judged by it.
3. **Separate the author from the judge.** Test writers and reviewers never see the implementer's context. Visual review uses a different model, or at least a fresh context.
4. **Gates are code, not prompts.** A script decides pass/fail from structured outputs. Agents can't edit gate configs, locked tests or the manifest.
5. **Same state before comparison.** Never compare screenshots unless the probe proves both apps are in the same semantic state.
6. **Evaluate the evaluator.** Track how often the harness catches seeded defects, and how often it raises false alarms.
7. **The owner merges every PR.** Agents run unattended on their own feature branches and open PRs. They never merge. Merging accepts the checkpoints and flows the PR lists.
8. **Add gates on evidence.** The Phase 1 pilot runs the **minimum gate set**: `integrity`, `behavior`, `journey` (state, trace and persisted-state diffs), `review` (the architecture and parity reviewers, `reviewer` role only) and the owner's review. Parts marked *after pilot, on evidence* are added only when an escape (a parity bug the gates missed) or the pilot's reviews show they're needed (#12). The harness must not become the project. The pilot (`today.index`, #98) is done; the post-pilot work is tracked in #101.

## 2. The parity manifest (source of truth)

`docs/parity-manifest.yaml`, generated in Phase 0 from the navigators and screens, then curated by hand:

```yaml
- feature: exercise.single
  rn_sources: [reference/rn/app/screens/exercise-screens/exercise-single/, reference/rn/app/components/exercise-timer/, reference/rn/app/utils/exercise-timer.ts]
  states:                           # every reachable state worth proving
    - id: exercise.single.playing
      fixture: accounts/subscriber + content/default
      entry: shared/e2e/subflows/open-first-library-exercise.yaml
    - id: exercise.single.paused
    - id: exercise.single.landscape
    - id: exercise.single.offline-error
  checkpoints: [skeleton, video-playback, timer+beep, pause/resume, orientation, persist-completion]
  bug_parity: []                    # decision IDs from the feature's plan: bugs fixed or deliberately kept
  status: { ios: pending, android: pending }   # pending | in-progress | accepted | retired
```

Flows are listed in the same file. A flow can span features, so it names the checkpoints it requires:

```yaml
flows:
  - id: movement-library-exercise
    kind: maestro                   # maestro | manual
    source: shared/e2e/flows/movement-library-exercise.yaml
    requires: [exercise.single/skeleton, exercise.single/timer+beep]
    guards: [ios/Features/Exercise/, android/feature/exercise/]
    checks: [timer beep is audible, video starts without a visible stall]   # what automation can't judge
    human: { ios: pending, android: pending }   # pending | accepted
```

The 17 Maestro journeys are the first entries. Journeys `.maestro/FLOWS.md` lists as uncovered get `kind: manual` entries: completing a purchase, the subscription sale and receipts, saving profile, password and reminders, resetting progress, deleting an assessment, camera capture, awards and landscape video. Exclude only what the retirement review retires.

The curated file also has fields the examples above leave out:

- Each feature has `screens` (the screens it owns; each screen belongs to exactly one feature) and `risk` (`normal` or `high`).
- Each state has a `session` (`signed-in` or `signed-out`), an optional `access` (the account's access level, when it isn't the Maestro test account's, or a map of the viewer's access fields, such as `{ userAccessLevel: manualOnly, romStrongAccess: true }` for an account that also bought a manual; reached by mocking the access responses for that account, not with other accounts) an optional `hold` (a short-lived state, such as a loading spinner: the GraphQL operations it waits for, which the flow capturing it holds with a `# hold:` header so the screen stays in it), an optional `empty` (an empty state, such as nothing scheduled: the GraphQL operations whose lists the flow capturing it empties with an `# empty:` header), an optional `fail` (an error state, such as a session that can't be refreshed: the GraphQL operations the flow capturing it fails with a `# fail:` header) and an optional `note`. Features with no screen of their own (importer, session, push) sit in the `app` area.
- Each Maestro flow has `fixture`, `screens` and `rn_guards`, copied from the flow's header and `FLOWS.md`.
- Each manual flow has a `journey` and lists its steps in `checks`.
- Each `retired` entry names one screen, flow, state or component (by its `reference/rn` path, optionally limited to one screen with `on`) with a reason.

`rn2native manifest check` validates the file against `shared/test-ids`, `shared/e2e/FLOWS.md` and the flow headers. The pre-push hook (`.githooks/pre-push`, enabled by `libexec/install-git-hooks`) runs it through `rn2native ci`, when the manifest or its inputs change; it needs the private `reference/rn` submodule. It reports screens and flows not yet in the manifest as gaps, which fail only with `--complete`. `rn2native manifest draft <area>` prints starting entries for an area. The manifest is curated one area (slice) at a time.

Release gate: `accepted states on both platforms / total non-retired states` and `accepted flows on both platforms / total non-retired flows` must both be 100%.

## 3. Harness components

### 3.1 Shared journeys (Maestro)

- **Built in RN (#56):** 17 ID-only flows in `.maestro/` plus `FLOWS.md` (journey → flow → screens asserted, state-changing or not, what isn't covered). Each flow names its fixture (`# fixture: subscriber`) and the paths it guards (`# guards: …`). They're copied to `shared/e2e/` at the freeze and owned there, and must keep passing against RN as well as native.
- `takeScreenshot` points are added per checkpoint by `parity-test-writer`. The existing flows assert arrival on every `<Group>_Screen` they visit, which gives the natural checkpoint boundaries.
- ID contract in `shared/test-ids/test-ids.json` (`rn2native-test-ids/1`: `ids`, `listItems` patterns `<base>_<contentId>`, `screens` → root ID + routes), exported by the RN repo's `bin/export-test-ids` and generated into a Swift enum and a Kotlin object (committed, freshness-checked in CI). RN `testID` maps to `.accessibilityIdentifier` on iOS and to Compose `testTag` with `testTagsAsResourceId = true` on Android.
- One run = `{app: rn|native} × {os: ios|android} × flow`. Each run uses its own `--driver-host-port` and output dir; the RN repo's README already documents this.
- **Runner (built, #3):** `rn2native parity run|null-test <flow> --device <os>:<id> --out <dir>` splits a flow into checkpoint segments, runs each through `reference/rn/bin/e2e` and pulls the probe after each; `rn2native parity compare <a> <b>` compares two runs. Every run starts from a seeded fixture: the flow's own, or `subscriber` for flows that name none, which otherwise start wherever the previous flow left the device. The app's clock starts at 2026-11-07T08:00Z (`--clock` to change). `--access` / `--backup empty` seed the response mocks, and a flow's `# hold: Op, …` header seeds a hold mock: those operations are traced but never sent or answered, so a short-lived state stays on screen (#42). An `# empty: Op, …` header seeds an empty mock: those operations are sent, but their top-level lists reach the app empty, so an empty state shows whatever the server holds for the clock's date. A `# fail: Op, …` header seeds a fail mock: those operations are never sent and are answered with a GraphQL error, so an error state shows while the test account's session stays valid. Maestro driver failures, segments hung for 20 minutes, and a step failed under another app's system dialog ("Pixel Launcher isn't responding") are INFRA, not FAIL. Keep the RN recordings as reference material for `rn-explorer` and for engineers.
- **Reference builds:** RN references come from `E2E=1` **release** builds: on iOS `--mode Release`, on Android the `e2e` build type (release with debug signing, RN #59). The #56 results come from debug builds, where LogBox toasts swallow taps. Build from a full RN clone at `rn-reference-freeze`; `reference/rn` has no Pods or `node_modules`.
- **Reference captures:** `evidence/rn-reference/<os>/<flow>/{a,b}/` (git-ignored), from `rn2native parity null-test`. Each run holds `<NN>-<Screen>/{state.json,trace.jsonl,trace-full.jsonl}`, `run.json` and `persisted.json`. Run one Maestro driver at a time: `bin/e2e` sets no `--driver-host-port`, so two runs clash. Signing out on one device seems to end the test account's session on the other, so the auth flows run last.
- **Seeding:** by writing MMKV files, not launch arguments (§3.2).

### 3.2 Parity probe (our minimal Tardis)

**The RN side is built (#55); its contract is in the RN repo's `docs/native-migration/README.md`.** Summary:

| Capability | RN implementation | Native implementation (`ios/Modules/Sources/ParityProbe`, `android/app/src/debug/.../probe`) |
|---|---|---|
| Build gate | `__E2E__`, true only with `E2E=1`; `bin/check-release-bundle` proves the probe is absent from store bundles | Debug builds only (`rn2native app build --variant e2e` is a Debug build): every iOS probe file is `#if DEBUG`, and Android's is in the `debug` source set with a no-op in `release`. The release-artifact check on the `.ipa`/`.aab` is still to build |
| Seed | `bin/seed-legacy-fixture` writes a `rn2native-legacy-state/1` fixture into the app's **default MMKV files** from the host (`--merge` overlays only the fixture's keys and keeps the device's session) | Same tool, unchanged. Native apps have the same bundle IDs, so the same container paths. Seeding always resets `mm-parity`, so a debug build that finds no `state.json` there at launch knows it was seeded and **re-runs the importer**: progress is imported again, and the RN session too if the app is signed out or the session is a new one (`rn2native app sign-in`; the importer keeps a SHA-256 of the last token it took, never the token). So every parity run also exercises the importer |
| Clock | `--clock <iso>` stored in the `mm-parity` MMKV instance; the app's clock starts there and runs on | Native debug builds read the same key; `AppEnvironment.clock` is the seeded clock |
| State | `state.json` rewritten on every navigation change, GraphQL response and (debounced) store change: `sequence`, `reason`, route (current, path, tree), **redacted MST store snapshots** | Emits the **semantic state** (§3.3) directly: exactly the schema's fields, nulls included, with the RN route name of the focused screen. Sections no native code owns yet report RN's store defaults; the code that ports that state fills them in |
| Trace | `network-trace.jsonl` (`graphql-trace.jsonl` from older probes), last 1000 requests: GraphQL operations (`operationName`, `operationType`) or HTTP requests (`kind: "http"`, `method`, `url`, `body`, `status`), each with `route`, redacted variables and errors ([data-layer.md](data-layer.md)) | Same format, from the GraphQL client (`recordResponse`) or the HTTP client's interceptor. A request's `route` is the focused screen, except that a root's first screens report the root's route (`bottomStack`) until the first move inside it, as RN does in every capture (React Navigation hasn't recorded the nested state while they mount) |
| Storage and pull | Both files live in the MMKV instance `mm-parity`; `bin/parity-pull` copies them off the device | The same `mm-parity` instance, written with the MMKV SDK at RN's version (2.4.0), so `bin/parity-pull` and `bin/seed-legacy-fixture` work unchanged (checked both ways against `bin/lib/mmkv-reader.mjs` / `mmkv-writer.mjs`) |

Two consequences for the harness:

- **No `checkpoint(name)` call.** The probe only keeps the *latest* state, and Maestro can't run a host command mid-flow. A checkpoint is therefore a **flow segment boundary**: the runner splits a flow at its checkpoints (subflows), runs segment → `parity-pull` → `takeScreenshot` → next segment, and cuts the trace window by `sequence`.
- **RN's state is MST-shaped and native's won't be,** so the comparator compares a projection, never raw snapshots (§3.3).

### 3.3 Normalizers and comparators (`src/parity/`)

| Comparator | Input | Rule |
|---|---|---|
| **State diff** | `state.json` RN vs native, both projected to `src/parity/state-schema.json` (`rn2native-parity-state/1`; in rn2native, since `shared/` holds only generated data: route name, user id, access level, per-manual flags, progress summary as counts and IDs, playback/timer state, content). `src/parity/project-rn-state.ts` maps RN's MST snapshot to it; native probes emit it directly. **Content (owner decision, 2026-11-14):** only `flows` (what Craft's Flow query returned) and `unloadedTables` (bundled tables that failed native's manifest check at launch; always 0 for RN) are compared. RN's stores load the bundled tables lazily per screen and keep them in `root`, so their counts record which screens earlier runs opened on the device (the same step read 4 on one platform and 640 on the other) | Exact match on semantic fields; a per-field ignore list (timestamps, UUIDs) that needs review to extend. The projection's mapping is reviewed like a test, and changing it requires engineer approval |
| **Trace diff** | normalized traces (RN routes and native routes both expressed as RN route names via `test-ids.json` `screens`) | Same op names, counts, variable values and the route each op is tied to; tokens and timestamps stripped; order compared within a checkpoint window, except that queries one route sends back to back may arrive in either order (mutations and route changes still fix it). This is the Shopify event comparison adapted to GraphQL |
| **Persisted-state diff** | storage after the journey: RN's MMKV dumped by `bin/dump-legacy-fixture` (sanitized), projected to `rn2native-parity-persisted/1`; native probes emit that directly | The stored progress files equal the reference's: finished manual and protocol rows, assessment results, awards, streaks, guide flags. Record ids (timestamps) are dropped |
| **A11y tree diff** (*after pilot, on evidence*) | Maestro hierarchy dump | Same set of labelled, actionable elements; roles and labels match; missing labels are blockers |
| **Visual review** (report-only until calibrated, #158) | matched screenshot pair + checkpoint scope | LLM vision verdict (§3.4) |

**Fixed bugs.** A `fix` decision names the behavior that intentionally differs from the reference. Comparators and the visual reviewer accept only that named difference. Fixtures gain an override keyed by decision ID, and the RN golden tables stay unchanged, so the RN-vs-RN null test still holds.

### 3.4 Visual reviewer contract

Built report-only (`.rn2native/visual.json` `blocking: false`): the gate notes its verdicts for the owner and never blocks, until its catch and false-alarm rates are known. Host-side snapshot tests still give agents visual feedback while they iterate (§5). The prompt is the protected `skills/port-vision/SKILL.md`; answers carry `"schema": "rn2native-vision/1"`.

Prompt: "perfectionist design reviewer". Input: reference PNG, candidate PNG, checkpoint scope (which regions were built), platform-deviation allowlist (for example native back button, system sheets). Output must be JSON:

```json
{ "verdict": "PASS|FAIL|INVALID",
  "differences": [{ "region": "nav bar title", "bbox_pct": [0.1,0.05,0.8,0.1],
                    "severity": "blocker|major|minor|allowed-platform-deviation",
                    "description": "title ~15% smaller relative to screen width",
                    "fixable": true }] }
```

Rules from Helix: judge sizes **proportionally**; fixable differences block by default; out-of-scope regions are ignored; INVALID if the states differ. Pre-check: the gate runner refuses to call the reviewer unless both `state.json` hashes (filtered to semantic fields) match. Capture at the same device class, scale, theme, dynamic type size and scroll position.

## 4. Agent roles

Implemented as portable skills in `skills/`, run in separate processes by `rn2native agent run`. `.rn2native/agents.json` maps each skill to a role (`skills`) and each role to a model and tool set (`roles`). Every role has narrow tool access. Commands and output formats are in [`TOOLING_CONTRACT.md`](TOOLING_CONTRACT.md).

| Job | Skill | Role | Sees | Produces | Can write |
|---|---|---|---|---|---|
| Plan | `port-plan` | `reasoner` | RN source, running RN via probe | Checkpoint list (few words each) + behavior/edge checklist with source refs | `plans/<feature>.md` |
| Test writing | `port-tests` | `reasoner` | RN source, fixtures, plan; **not** native code (a separate view that leaves native code out is after the pilot, if the test-lock hash isn't enough) | Behavior tests (XCTest, JUnit) against the feature-model API; Maestro checkpoint flow; fixture expectations | `ios/**/Tests`, `android/**/test`, `shared/e2e/`, `shared/fixtures/` (then locked) |
| Implementation (iOS or Android) | `port-implement` (loads `port-visual`, `port-device` as needed) | `worker` | Plan, locked tests, RN source, architecture doc, applicable `AGENTS.md` files | One checkpoint of code | Feature module in its worktree only |
| Scaffolding | `port-scaffold` | `worker` | Templates, generators | Empty feature module | `data.write` paths only |
| Visual verdict (*after pilot, on evidence*) | none (protected prompt) | `vision` | Screenshot pair + scope only (different model family) | §3.4 JSON | `evidence/` |
| Architecture review | `port-review`, `kind: arch` | `reviewer`, or `reviewer-high-risk` for a `risk: high` feature; the rest of the routing is after the pilot, on evidence | Diff + architecture doc, fresh context | Findings citing rule IDs | `evidence/` |
| Parity review | `port-review`, `kind: parity` | `reviewer`, or `reviewer-high-risk` for a `risk: high` feature; the rest of the routing is after the pilot, on evidence | Diff + RN source + plan, fresh context | Behavior/edge-case gaps, missed states | `evidence/` |
| Drift sweep (every ~10 checkpoints; *after pilot, on evidence*) | `port-review`, `kind: drift` | `reviewer-high-risk` | Whole native tree | Duplication, drift, performance hotspots; `rn2native` turns them into a refactor checkpoint in `plans/` | `evidence/` |

The harness runs pi with `--no-skills --no-extensions --no-mcp`, so a run loads only its own skill and gets only its role's tools. The `--tools` allowlist alone would leave MCP tools enabled. An enforcement extension, if added, is passed explicitly with `-e`.

**Enforcement** (scripts, not trust; harness hooks such as a `pi` `tool_call` extension can add an earlier block but are optional):
- The integrity gate, replayed in CI from trusted tooling, fails on any diff by implementer agents to `reference/rn/` (read-only submodule), `.rn2native/`, `docs/parity-manifest.yaml`, generated files under `ios/`/`android/` (change the `shared/` source and regenerate instead), locked test files (sha256 in `plans/<feature>.lock`) and other worktrees' modules.
- The gate runner verifies the plan hash and the test-lock hash before running gates. A changed plan invalidates approval.
- Tests can only be changed by re-running `parity-test-writer` with an engineer-approved reason. That change is recorded in the evidence.

## 5. Gate runner (`src/parity/gate.sh <feature> <checkpoint> <platform>`)

Deterministic order; the first failure stops the run and returns structured feedback to the implementer. The pilot ran steps 1–3 and 5–7 (principle 8). Step 4's visual review now runs report-only: it notes its verdicts and never stops the run. Its a11y tree diff is after the pilot, on evidence.

1. **Integrity:** plan hash approved, tests locked, lint/format/static analysis clean (SwiftLint, detekt, ktlint), build OK.
2. **Behavior:** headless feature-model tests + shared fixture tables (access rules, streaks, awards, grading, import). No simulator. The agent iterates here most.
3. **Journey:** Maestro checkpoint flow on the native app; state, trace and persisted-state diffs against the **cached RN reference capture** of the same flow and fixture.
4. **Visual + a11y:** matched-state precheck → visual reviewer → a11y tree diff. The visual reviewer is built and report-only while `.rn2native/visual.json` says `blocking: false` (TOOLING_CONTRACT §5): it reviews every capture point the journey ran and notes what it finds in the summary and the PR body. *After pilot, on evidence:* the a11y tree diff, and skipping the reviewer for a change that touches no UI paths.
5. **Code review:** `arch-reviewer` and `parity-reviewer` in parallel, both on the `reviewer` role, or `reviewer-high-risk` for a `risk: high` feature (the rest of the routing, audits and drift sweeps come after the pilot, on evidence). Every finding is fixed, answered or explicitly rejected by the engineer with a reason. The porter answers a finding that the reference, the plan or native's design already settles with a citation (`rn2native finding answer`); the next review drops it or restates it, and a restated finding is escalated (`review-dispute`). The owner settles a dispute, or any finding the reviewer is wrong about, with `rn2native finding reject`: later reviews are told not to raise it. Answered findings are listed in the checkpoint summary and the PR body for the owner. Reviews converge: the first review of a run reads the whole checkpoint, and each later one reads only the changes since the review before, checks that review's findings, and raises new ones only on changed lines. Only blocker and major findings fail the gate; minor ones, and a later review's findings outside the changes, are noted in the summary and the PR body. Parity is judged against the checkpoint's plan lines and the RN code they cite. If anything changed, rerun the affected gates.
6. **Commit:** a checkpoint that passes every gate is committed with its evidence to the feature branch. The next checkpoint starts without waiting.
7. **PR and owner merge (one per feature, both platforms):** when the feature's checkpoints are done on iOS and Android, the agent opens one PR. Checkpoints stay per platform inside it. For each flow it completes, the PR has RN and native recordings side by side, parity diffs, known deviations and the flow's `checks`. The owner runs those flows on the app and merges. PR comments become repair checkpoints on the same branch and go to `AGENTS.md`/lint. A PR that changes a flow's `guards` lists that flow again. `guards` name feature paths, not shared foundations, which nightly runs and visual regression cover.

**Fast visual loop.** While iterating, agents render a feature's screens for given states on the host (`rn2native feature render`: swift-snapshot-testing under `swift test`, Roborazzi or Paparazzi on the JVM), with the same feature model as the behavior tests. Snapshots are for iteration, not a parity verdict against RN; simulator runs (`journey`, later `visual`) happen at the end of each checkpoint.

RN reference captures are made once per `{flow, fixture, os}` from the code-freeze commit and cached. They're regenerated only if a critical RN hotfix lands during the freeze.

Evidence bundle: `summary.md`, test reports (JUnit XML / xcresult summary), `state.diff`, `trace.diff`, screenshot pairs, `visual.json`, `a11y.diff`, reviewer findings with dispositions, and hashes. The PR merge is the sign-off. Bundles are git-ignored except `summary.md`. Screenshots use synthetic accounts only.

## 6. Evaluating the evaluator

The RN-vs-RN null test and mutation seeding for the state, trace and persisted-state comparators are done (#3). The rest of this section, including the monthly review, is after pilot, on evidence.

Before trusting the harness, and then monthly:

- **Mutation seeding.** `src/parity/mutate.ts <reference-run> <candidate-run>` covers the state, trace and persisted-state comparators (an inverted access row, a dropped variable, a mutation sent twice, a skipped progress write) and prints a catch rate per comparator. `rn2native harness mutate --gate visual` seeds the visual ones into RN reference screenshots (padding shift, a 15% smaller title, swapped labels, an erased element, a recolored band, and an unchanged control for false alarms) and reports per change how often the gate's own review catches it (a blocker or major difference) and locates it. a11y mutations come with that gate. The full list: a script applies known regressions to a copy of an accepted checkpoint: shift padding 8pt, shrink a font 15%, swap two labels, drop a GraphQL variable, call a mutation twice, skip a progress write, remove an a11y label, invert one access-table row. Each must be caught by the expected gate. Track a **catch rate per gate**. The visual gate's catch rate decides how much human screenshot review is still needed.
- **RN vs RN null test.** Running the harness RN-against-RN on two runs must yield PASS. Any failure is flakiness or a missing normalizer.
- **False-alarm log.** Every engineer override of a gate is tagged. A rising rate means the gate needs tuning, not more overrides.
- **Escape review.** Every parity bug found by a human or in beta gets a root cause ("which gate should have caught this?") and a new fixture, flow or rule.

## 7. Cadence and scale

- Per checkpoint: gates 1–2 locally on every agent iteration, with host-side snapshots for visual feedback; 3–5 at checkpoint end (gate 4 report-only).
- Nightly: all accepted flows on both native platforms against the frozen RN captures; the coverage dashboard is `parity-manifest.yaml` status plus the latest bundle per state.
- Autonomy: agents run unattended through the gates, with no approval between checkpoints, and gates never relax. Each feature ends in one PR covering both platforms, which only the owner merges. At most two agent PRs (two features) may be open at once; beyond that, new checkpoints are blocked so review keeps pace.
- Review harvesting: after each merge the owner runs `rn2native pr harvest <pr>`, which turns the PR's review comments into proposed edits to `AGENTS.md`, the architecture docs, lint rules or skills, so each comment becomes a standing rule.

## 8. Build order (fits Phase 0 → 2)

1. ~~ID contract + RN `testID` backfill; golden Maestro journeys on RN (iOS + Android).~~ Done (#55, #56).
2. ~~RN probe, seeding, clock, pull, release check.~~ Done (#55).
3. ~~Shared fixture tables run against the RN TS via Node.~~ Done (#55, `yarn test`).
4. ~~`reference/rn` submodule at the freeze tag, `rn2native sync-reference`, `shared/e2e/` copied from `.maestro/`.~~ Done.
5. ~~State schema + RN projection, trace normalizer, checkpoint segmentation in the runner; cached captures from an RN `E2E=1` release build; the RN-vs-RN null test passes; mutation seeding for state, trace and persisted state.~~ Done (#3, PR #13).
6. ~~`rn2native` with what the pilot needs (#6): role runner, `integrity`, `behavior`, `journey` and `review` gates (`reviewer` role only), host-side `rn2native feature render`, PR creation with one PR per feature, evidence summaries.~~ Done; `rn2native run` chains the pipeline (#45).
7. ~~Native probes (Phase 1 shells) using the same contract (state, trace, clock, mocks, persisted state, importer re-run on seed).~~ Done.
8. ~~Phase 1 pilot (`INITIAL_MIGRATION_PLAN.md` §6) with the minimum gate set.~~ Done: `today.index` (#98).
9. *After pilot, on evidence* (#101):
   - Visual reviewer and its JSON contract: built report-only (#158, #159). **Next:** its calibration by mutation seeding on RN screenshots (`rn2native harness mutate --gate visual`), which decides when it blocks.
   - Not built: a11y tree diff; the rest of the review routing to `reviewer-high-risk` and the audits; drift sweeps; the rest of §6.
