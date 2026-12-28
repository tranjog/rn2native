# iOS architecture

Each rule has a stable ID. Reviewers cite it, and lint messages start with it. The same number is the same rule in [architecture-android.md](architecture-android.md). **Lint** names what enforces a rule; **Review** means a reviewer checks it.

New features start from `rn2native scaffold apply feature <feature> --platform both`.

Layers: `View → model → use case → repository → local, network or SDK adapter`.

**IOS-ARCH-001.** One module per feature: `<Name>Feature` in `ios/Modules/Sources/Features/<Name>`, with `<Name>FeatureTests` and `<Name>FeatureSnapshots`. It depends only on `Core` and `DesignSystem`.
*Why:* Fast build and test loops, and no feature reaches into another; shared code goes in the core modules. *Lint:* `Package.swift` builds every feature from its `features` list with only those dependencies, so the compiler rejects anything else.

**IOS-ARCH-002.** A feature's surface is `@MainActor @Observable final class <Name>Model`, with `send(_ action: Action) -> Task<Void, Never>` and `public private(set) var state: State`. `Action` cases and `State` fields have the same names as on Android.
*Why:* Tests, `rn2native feature drive` and the parity probe drive a feature the same way on both platforms, and reviewers compare the two side by side. *Lint:* SwiftLint (`state` is read-only). *Review:* the rest.

**IOS-ARCH-003.** `State` is a `Codable`, `Equatable` value with no UI or framework types, and `Action` is `Codable`.
*Why:* `rn2native feature drive` and `render` exchange actions and states as JSON, the same on both platforms, and tests compare values. *Review.*

**IOS-ARCH-004.** The clock, network, storage and SDKs come in through the model's `Dependencies`, built from `AppEnvironment`. Features never call `Date()`, `URLSession`, `UserDefaults`, `FileManager.default`, Keychain or SDKs directly, nor `AsyncImage`. The API client names each request and asks `AppEnvironment.network` (the parity probe, in debug builds) for mocks and to record it; what users see and what the app decides on is reported to `AppEnvironment.parity`.
*Why:* Tests and parity runs fix the clock and mock the backend; direct calls make runs unrepeatable. *Lint:* SwiftLint.

**IOS-ARCH-005.** Screens are stateless: `<Name>Screen(state:send:)` draws a state, and only `<Name>View` holds the model.
*Why:* Snapshots render any state with no model or network. *Review.*

**IOS-ARCH-006.** User-facing copy comes from `__Prefix__Strings.<Group>.<key>`.
*Why:* Both platforms show the same copy, from one source (`shared/strings`). *Lint:* SwiftLint.

**IOS-ARCH-007.** Colors and fonts come from `__Prefix__Color` and `__Prefix__FontName`; images come from asset keys (`shared/assets/manifest.json`).
*Why:* The tokens are shared with Android (`shared/design`), so literals drift from them. *Lint:* SwiftLint.

**IOS-ARCH-008.** Every element a flow touches has `.accessibilityIdentifier(TestID.<Group>.<key>)`, never a literal.
*Why:* The Maestro flows are shared by both platforms and find elements by these IDs only. *Lint:* SwiftLint (literals). *Review:* missing IDs.

**IOS-ARCH-009.** Never edit generated code: `Sources/*/Generated/`, `Sources/Core/Resources/`. Change the RN app or `shared/`'s settings and run `rn2native gen`.
*Why:* One source for both platforms. *Lint:* `rn2native ci` checks the generated code is current.

**IOS-ARCH-010.** Work a screen does when it first appears (RN's `useEffect(..., [])`) runs once per screen: the model's `onAppear` starts it only the first time (`state.appeared`). Work repeated each time the screen comes back into focus (`useFocusEffect`, a `focus` listener) gets its own action.
*Why:* SwiftUI calls `onAppear` again each time the screen shows, such as when popping back to it, while RN keeps the screen mounted and doesn't rerun the effect. *Review.*

**IOS-ARCH-011.** Screens are SwiftUI, with no UIKit (`UIViewRepresentable`) and no storyboards in a feature. When SwiftUI can't do something the RN app does (text laid out exactly as RN lays it out, a platform view such as a map), wrap it once as a component in `DesignSystem` and use that.
*Why:* One UI framework per platform keeps features alike on both, and keeps the interop in one place, reviewed once. *Lint:* SwiftLint (`ios_arch_011_swiftui_only`).
