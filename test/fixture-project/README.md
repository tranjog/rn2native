# Fixture project

A tiny, synthetic native project in the layout rn2native works on, for rn2native's own tests. Its
`.rn2native/` directory marks it as the project root, so the tests run with this as the current
directory (`npm test`). Nothing here is a real app: names, flows and data are made up.

The Android registry sits under `com/mobilitymanual/...` because the scaffolder's paths are still
fixed to that package; it moves when the package becomes configuration.
