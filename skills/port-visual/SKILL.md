---
name: port-visual
description: Run the visual parity check for a checkpoint and act on its verdict. Use for screenshot comparison, visual diffs, or visual-gate FAIL and INVALID results.
---
While `.rn2native/visual.json` says `blocking: false`, the visual gate is report-only: it always passes and the owner judges what it notes in review. Then don't act on it. This skill applies once it blocks.

Input: `<feature> <checkpoint> <ios|android>`

1. If there is no current visual result, run `rn2native visual run <input>`.
2. Act on `status`:

| Status | `failures[].id` | Action |
|---|---|---|
| `PASS` | | Return to the calling workflow |
| `INVALID` | `capture-size`, `blank-frame`, `reviewer-invalid` | Recapture once: `rn2native gate <input> --through visual`. Do not change app code |
| `INVALID` | `state-mismatch` | Recapture once. If it repeats, run `rn2native gate <input> --through journey` and repair that |
| `FAIL` | `visual-difference` | Apply the rules below |
| `FAIL` | `a11y-diff` | Add the missing or wrong label or role, within the checkpoint's write paths |
| `INFRA` | any | Follow `../port-device/SKILL.md` |

## `visual-difference` rules

- Fix each entry with `fixable: true`, working from `region`, `bbox_pct` and `message`.
- Take sizes and colors from the design tokens in `shared/design/`.
- Skip entries with severity `allowed-platform-deviation`.
- After fixing, rerun `rn2native gate <input> --through behavior`, then `rn2native visual run <input>`.

## Stop

Run `rn2native escalate <run_id> --reason <code> --note "<one line, at most 300 characters>"`, then stop:

- `protected-change`: needs a token, mask, allowlist or reviewer-prompt change
- `review-dispute`: an unfixable entry blocks the gate, or a repeated entry contradicts the images
- `no-progress`: `data.no_progress` is `true`, or `INVALID` remains after recapture and journey repair
