# iOS

SwiftUI app, iOS 17+, bundle ID `__bundle_id__` (the RN app's, so it installs over it).

Screens are SwiftUI only. UIKit appears only inside `DesignSystem`, wrapped once as a SwiftUI component, for what SwiftUI can't do (IOS-ARCH-011).

- `App/`: the app target. `__Project__.xcodeproj` uses synchronized folders: add files on disk, never edit `project.pbxproj` for them.
- `Modules/Package.swift`: one target per module (`Core`, `DesignSystem`, `Probe`, `AppShell`, `__Prefix__TestSupport`). Features are listed in `features` and live in `Modules/Sources/Features/<Name>`; create them with `rn2native scaffold apply`, which also registers their routes in `AppShell/FeatureRegistry.swift`. The app links `AppShell` alone, which depends on every feature.
- `AppShell`: the RN navigation by route name, opening on the RN app's launch screen. Features move between screens with `AppEnvironment.navigator` and are shown through `<Name>View(environment:)`.
- `Probe`: the parity probe, debug builds only (`#if DEBUG`). It sets the clock, answers the network mocks a flow seeds, and writes the app's state for `rn2native parity`. Features never use it: they report through `AppEnvironment.parity`, and the API client through `AppEnvironment.network`.
- Module tests run on the Mac (`swift test` in `Modules/`, or `rn2native feature test <feature>`).
- Architecture rules (`IOS-ARCH-nnn`): [`docs/architecture-ios.md`](../docs/architecture-ios.md).
- Generated, do not edit: `Modules/Sources/*/Generated/`, `Modules/Sources/Core/Resources/`. Regenerate with `rn2native gen`.
- Copy: `__Prefix__Strings.<Group>.<key>`. Test IDs: `TestID.<Group>.<key>` as `.accessibilityIdentifier`. Colors and fonts: `__Prefix__Color`, `__Prefix__FontName`. Images: `Image("<asset key>")` from `shared/assets/manifest.json`.
- `Generated/` (git-ignored) holds synced assets; the build's first phase refreshes it.
