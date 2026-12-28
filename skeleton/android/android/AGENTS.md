# Android

Compose app, minSdk 26, application ID `__application_id__` (the RN app's, so it installs over it).

Screens are Compose only. Android Views appear only inside `:designsystem`, wrapped once as a composable, for what Compose can't do (AND-ARCH-011).

- Modules: `:app`, `:core`, `:designsystem`, `__data_module__` (the data layer), `:testing` (test helpers); features go in `feature/<name>` as `:feature:<name>`, created with `rn2native scaffold apply`, which also registers their routes in `app/.../shell/FeatureRegistry.kt`. `:app` depends on every feature module. Versions only in `gradle/libs.versions.toml`.
- The shell (`app/.../shell/`) mirrors the RN navigation by route name, opening on the RN app's launch screen; features navigate with `AppEnvironment.navigator` and are shown through `<Name>Route(environment)`.
- The parity probe is in `app/src/debug/.../probe/`, with a no-op in `src/release/`. It sets the clock, answers the network mocks a flow seeds, and writes the app's state for `rn2native parity`. Features never use it: they report through `AppEnvironment.parity`, and the API client through `AppEnvironment.network`.
- Architecture rules (`AND-ARCH-nnn`): [`docs/architecture-android.md`](../docs/architecture-android.md).
- Generated, do not edit: `core/src/main/kotlin/.../generated/`, `core/src/main/res/values/*_strings.xml`, `designsystem/src/main/kotlin/.../generated/`. Regenerate with `rn2native gen`.
- Copy: `R.string.<group>_<key>` from `:core`. Test IDs: `TestTags.<Group>.<key>` as `Modifier.testTag`, with `testTagsAsResourceId` enabled at the root. Colors and fonts: `__Prefix__Colors`, `__Prefix__Fonts`. Images: `R.drawable.<asset key>` (synced from `shared/assets` at build time).
