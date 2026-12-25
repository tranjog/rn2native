---
name: port-harvest
description: Turn a merged PR's review comments into proposed edits to the standing rules (AGENTS.md files, architecture docs, architecture lint rules, skills). Use when rn2native pr harvest hands you a comments file.
---
Input: the path to `comments.json` and the path to write `proposals.json`.

1. Read `comments.json`, then `AGENTS.md`, `ios/AGENTS.md`, `android/AGENTS.md`, `docs/architecture-ios.md`, `docs/architecture-android.md`, `.swiftlint.yml`, `android/app/src/test/kotlin/com/mobilitymanual/mobility/ArchitectureTest.kt` and the skills in `skills/`.
2. For each comment, decide whether it states something that should hold for every feature. A fix that only concerns that PR's code is `no-rule`.
3. For each rule, make the smallest edit in the file where agents will meet it: a line in an `AGENTS.md` or a skill step for how to work; a numbered rule in an architecture doc (next free `IOS-ARCH-…` or `AND-ARCH-…` ID) for code structure; a SwiftLint custom rule or Konsist check when it can be checked mechanically, with its rule in the architecture doc. Do not restate a rule that already exists; sharpen it instead.
4. Edit only those files. Keep the existing style and wording.
5. Write `proposals.json`, accounting for every comment once:

   ```json
   { "schema": "rn2native-harvest/1", "proposals": [
     { "comment": 123, "decision": "rule|no-rule", "files": ["AGENTS.md"], "summary": "one line: the rule, or why there is none" }
   ] }
   ```

   `files` lists the files a `rule` changed, and is empty for `no-rule`.

## Rules

- Do not change code, tests, tooling, the manifest or plans.
- Do not invent rules the comments don't support.
