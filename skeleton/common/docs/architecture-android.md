# Android architecture

Each rule has a stable ID. Reviewers cite it, and lint messages start with it. The same number is the same rule in [architecture-ios.md](architecture-ios.md), which also gives the reasons. **Lint** names what enforces a rule; **Review** means a reviewer checks it. Konsist rules live in `android/app/src/test/.../ArchitectureTest.kt`.

New features start from `rn2native scaffold apply feature <feature> --platform both`.

Layers: `Route → ViewModel → use case → repository → local, network or SDK adapter`.

**AND-ARCH-001.** One module per feature: `:feature:<name>` in `android/feature/<name>`, package `__namespace__.feature.<name>`. It depends only on `:core`, `:designsystem` and the data module, plus `:testing` in tests. *Lint:* Konsist (imports and build scripts).

**AND-ARCH-002.** A feature's surface is `class <Name>ViewModel : ViewModel()`, with `fun send(action: <Name>Action): Job` and `val state: StateFlow<<Name>State>`. `Action` cases and `State` fields have the same names as on iOS (cases capitalized). *Lint:* Konsist. *Review:* names match iOS.

**AND-ARCH-003.** `<Name>State` is a `@Serializable` data class with no UI or framework types. `<Name>Action` is a `@Serializable` sealed interface whose cases carry `@SerialName` with the iOS case name, so `rn2native feature drive` sends both platforms the same JSON. *Lint:* Konsist. *Review:* field types and names.

**AND-ARCH-004.** The clock (`kotlin.time.Clock`), network, storage and SDKs come in through `<Name>Dependencies`, built from `AppEnvironment`. Features never call `System.currentTimeMillis`, `Clock.System`, `SharedPreferences` or SDKs directly. The API client names each request and asks `AppEnvironment.network` (the parity probe, in debug builds) for mocks and to record it; what users see and what the app decides on is reported to `AppEnvironment.parity`. *Lint:* Konsist.

**AND-ARCH-005.** Screens are stateless: `<Name>Screen(state, send, modifier)` draws a state, and only `<Name>Route` holds the ViewModel. *Lint:* Konsist.

**AND-ARCH-006.** User-facing copy comes from `R.string.<group>_<key>` in `:core`, resolved with `stringResource`. *Lint:* Konsist.

**AND-ARCH-007.** Colors and fonts come from `__Prefix__Colors` and `__Prefix__Fonts`; images come from `R.drawable.<asset key>`. *Lint:* Konsist (literals).

**AND-ARCH-008.** Every element a flow touches has `Modifier.testTag(TestTags.<Group>.<key>)`, never a literal. *Lint:* Konsist (literals). *Review:* missing tags.

**AND-ARCH-009.** Never edit generated code: `core/.../generated/`, `core/src/main/res/values/*_strings.xml`, `designsystem/.../generated/`. Change the RN app or `shared/`'s settings and run `rn2native gen`. *Lint:* `rn2native ci` checks the generated code is current.

**AND-ARCH-010.** Work a screen does when it first appears (RN's `useEffect(..., [])`) runs once per screen: the ViewModel's `OnAppear` starts it only the first time (`state.appeared`). Work repeated each time the screen comes back into focus (`useFocusEffect`, a `focus` listener) gets its own action. `LaunchedEffect` runs again each time the destination re-enters composition, while the ViewModel lives as long as its back stack entry. *Review.*

**AND-ARCH-011.** Screens are Compose, with no Android Views (`AndroidView`) and no XML layouts in a feature. When Compose can't do something the RN app does (a platform view such as a map or a web view), wrap it once as a component in `:designsystem` and use that.
*Why:* One UI framework per platform keeps features alike on both, and keeps the interop in one place, reviewed once. *Lint:* Konsist (Android view types in feature code).

Compose conventions (modifier parameters, remembered state) come from ktlint and Slack's Compose rules for Android Lint.
