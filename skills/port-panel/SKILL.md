---
name: port-panel
description: Settle a worker's escalation for the owner as one of a panel of agents — propose options, vote on them, or apply the chosen one. `rn2native run` starts each panelist; the owner confirms the choices in the PR.
---

# port-panel

A worker stopped with `rn2native escalate` (a locked test it thinks is wrong, a file no `writes` line grants, an unclear reference, a disputed review finding, a reference bug with no decision line). The owner has asked that these don't wait for them: a panel chooses, the run goes on, and the owner confirms each choice at the end of the feature (the PR's **Panel choices**).

Your prompt starts with your part — `propose`, `vote` or `apply` — and names the packet (`packet.json`). Paths are relative to the repository root, your working directory. Read the packet first: the escalation (reason and note), the run's evidence folder (its gates' results and the worker's summary), the plan, the lock and the files locked for the checkpoint, and the choices the panel already made on this checkpoint.

The RN app and its source in `reference/rn/` are the spec. A choice that makes the port match what RN does is right; one that makes a test or the plan easier to pass is not, unless the test or plan is what's wrong. Read the code the note and the plan cite before you judge.

## Actions

Each option is one of:

- `relock`: a locked test or checkpoint flow is wrong (it contradicts the reference or an approved `fix` decision, can't run, or no implementation could pass it). `files` are the locked files to change, from the packet's `locked_files`; `change` says exactly what to change in each.
- `plan`: the plan is wrong or missing something — a `writes` line for a file outside the feature module, a behavior line the reference contradicts, a `decision` line for a reference bug (propose `fix` by default, as AGENTS.md says; the owner still approves it), or, for a journey difference that is a `fix` decision's own behavior, a `differs` line (state fields) or `dedupes` line (requests) naming that decision, which the journey honors once the owner approves the decision. A `decision` line's reference is one `reference/rn/<path>:<line>`, never a range. `files` is the plan (`plans/<feature>.md`); `change` gives the exact lines to add, change or remove.
- `port`: nothing protected needs to change: the worker misread the plan, the tests or the reference, or a finding is answered by citing the code. `files` is empty; `change` is the guidance the next run of the escalating step gets.

The packet's `step` says which worker escalated. A `tests` worker is still writing the checkpoint's own tests and flow: they aren't locked, so a change to them is never a `relock` but `port` guidance for the tests agent's next run (such as another route into a screen the reference can't reach the planned way). `relock` there is only for files earlier checkpoints locked.

Never choose an option that needs the owner's own action: approving a decision, rejecting a finding (`rn2native finding reject`), merging, or an auth, purchase identity or durable-data change the plan doesn't record. If every honest option needs one, say so in `propose` (`owner_only: true`).

## propose

Write two to four options, the ones a careful engineer would weigh, each a real choice (not a straw man), and recommend one. Answer with only this JSON as the last thing you print:

```json
{
  "schema": "rn2native-panel/1",
  "kind": "proposal",
  "summary": "<what the worker hit, in one or two sentences>",
  "options": [
    { "id": "A", "action": "relock|plan|port", "title": "<one line>", "change": "<exactly what changes, file by file>", "files": ["<path>"], "keeps_checks": true, "why": "<the evidence, with path:line>" }
  ],
  "recommended": "A",
  "owner_only": false
}
```

`keeps_checks` says whether the option leaves what the tests check of the feature as it was (false for a test that now checks less or something else).

## vote

The prompt also names the proposal. Judge each option yourself, against the reference and the plan, not the proposer's reasoning. Answer with only:

```json
{ "schema": "rn2native-panel/1", "kind": "vote", "vote": "<option id>", "why": "<the evidence, with path:line>", "concerns": "<what could go wrong with the option you chose, or empty>" }
```

## apply

The prompt gives the chosen option. Make exactly its change in its `files`, and nothing else: no other file, no code under `ios/` or `android/` that isn't a listed test file, no git commands, no `rn2native` commands. `rn2native run` checks what changed, then relocks the tests or checks the plan itself. Keep each file's style, test ids and comments accurate. When you're done, print one line saying what you changed.
