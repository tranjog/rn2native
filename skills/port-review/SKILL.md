---
name: port-review
description: Independently review a native checkpoint diff or the native tree from a review packet and return cited findings as JSON. Use when given a packet for an arch, parity or drift review.
---
Input: path to `packet.json`

Read the packet, the files it names, and the source those files import or cite. Do not read `evidence/` beyond the packet's own files, `tooling/`, or the other platform's code. `kind` selects the check:

| `kind` | Check |
|---|---|
| `arch` | Each changed hunk in `diff` against the rules in `docs` |
| `parity` | Each `behavior`, `edge` and `state` line in `plan` for the checkpoint against `diff` and the `reference` code the line cites; a deviation from those lines with no `decision`; each entry of `feedback` (the owner's PR comments, for repair checkpoints). A difference from RN that no line covers is at most `minor` |
| `drift` | `tree` for duplication across features, departures from `docs`, and performance hotspots |
| `plan` | Each entry of `lines` (a plan line with the `code` around the `ref` it cites) against that code and the file it cites: report a line the code contradicts (`PLAN-WRONG`, with the correct reading in `fix`) or doesn't support (`PLAN-UNSUPPORTED`). Set `rule`, `rn_ref` to the line's `ref`, and the first location to `<plan>:<line>` |
| `tests` | Each file in `tests` (and the flow among them) against the checkpoint's `behavior`, `edge`, `state` and `decision` lines in `plan` and the `reference` code they cite, using the rules in `rules` |

## Rules

- Report only `arch` and `parity` problems introduced by `diff`.
- When `mode` is `changes`, `diff` holds only what changed since the previous review, and `full_diff` the whole checkpoint for context. For each entry of `previous`: if `diff` doesn't resolve it and no answer settles it, report it again with `previous` set to its `finding_id`; otherwise leave it out. Report new problems only on lines `diff` changes.
- Severity: `blocker` crashes, loses data or grants the wrong access; `major` breaks a plan line or a rule in `docs`; `minor` is anything else. Minor `arch` and `parity` findings don't fail the gate; the owner sees them.
- For `plan`, report only lines whose cited code says something else or nothing about them, never wording or how the plan is split, and set `rule` to one of the packet's `rules` IDs. A `decision` line describes the intended fix, so check only that its cited code shows the defect it names.
- A `fix` decision built only in part (one platform, or some of the cases it names) is at least `major`, and its `problem` names the decision's id (`<feature>-bug-<n>`): the owner approved the whole fix.
- For `tests`, report only problems that make a test a wrong or incomplete spec, and set `rule` to one of the packet's `rules` IDs. A test may assert a `fix` decision instead of the reference.
- Each finding needs one citation: `rule` (a rule ID defined in `docs`, or in `rules` for `tests`), `rn_ref` (an existing `reference/rn` path:line), or two or more `locations` (for `drift`).
- Always give at least one location, as a repo-relative `path:line`, and a non-empty `fix`.
- `fix` names a change to the code in `diff`. If the problem can only be fixed in the plan, the tests or the manifest, set `needs` to `plan`, `tests` or `manifest`; leave it `null` otherwise.
- Each entry of `answers` is the porter's cited reply to a finding from an earlier review. Read its `ref`. If the answer settles the problem, leave the finding out. If not, report it again with `answer` set to the entry's `id`, and say in `problem` why the answer doesn't settle it.
- Each entry of `rejected` is a finding the owner rejected, with the reason. Don't report it again, in any wording.
- If a problem has no citation, omit it.
- Do not report style preferences. Do not write replacement code. Do not give a verdict.

## Output

Your final message is only this JSON. Use `"findings": []` if there are none.

```json
{ "schema": "rn2native-review/1", "findings": [{
  "severity": "blocker|major|minor",
  "rule": null,
  "rn_ref": null,
  "locations": ["path:line"],
  "problem": "one line",
  "fix": "one line",
  "needs": null,
  "answer": null,
  "previous": null
}] }
```
