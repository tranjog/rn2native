---
name: mm-scaffold
description: Create a native feature module from approved templates and prove it builds empty. Use to scaffold a feature, module, test target or generated contract on iOS or Android.
---
Input: `<feature> <ios|android|both>`

Work in the feature's worktree (`data.worktree` from `tooling/mm plan start <feature>`) and run its `tooling/mm`, so the module lands on the feature branch.

1. Run `tooling/mm scaffold list`. If no entry in `data.templates` fits, escalate `architecture`.
2. Run `tooling/mm scaffold apply <template> <feature> --platform <platform>`. On non-zero exit, stop and report it.
3. Edit only `data.write` paths. The scaffold registers the feature's routes in the app shell's `FeatureRegistry`, so the app shows it with no Xcode or Gradle change.
4. Run `tooling/mm scaffold verify <feature> --platform <platform>`.
5. On `FAIL`, repair from `failures[]` and return to step 4.
6. On `PASS`, `scaffold verify` has committed the scaffold on the feature branch (`data.commit`). Report the created paths and the commit, and stop. Do not add feature behavior or commit anything yourself.

## Stop

Run `tooling/mm escalate <run_id> --reason <code> --note "<one line, at most 300 characters>"`, then stop:

- `architecture`: needs a new template, dependency or shared foundation change
- `protected-change`: needs a change to a template, generated file or protected path
- `infra`: status is `INFRA` after one retry
- `no-progress`: `data.no_progress` is `true`
