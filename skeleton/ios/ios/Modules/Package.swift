// swift-tools-version:6.2
// One package, one target per module. Each feature is three targets made from `features` below:
// <Name>Feature (Sources/Features/<Name>), <Name>FeatureTests and <Name>FeatureSnapshots
// (Tests/Features/<Name>Tests, <Name>Snapshots). Features depend on the core modules only.
// AppShell (the app's navigation) depends on every feature, so the app links AppShell alone and a new
// feature needs no Xcode change. macOS is listed only so `swift test` runs module tests on the host.
import PackageDescription

// Warnings fail the build. Every target, features included, takes these settings.
let strict: [SwiftSetting] = [.treatAllWarnings(as: .error)]

// Feature modules, one per feature. `rn2native scaffold apply` adds a feature's name here.
let features: [String] = [
    // port-scaffold: features
]

let core: [Target.Dependency] = ["Core", "DesignSystem"]

let featureTargets: [Target] = features.flatMap { name in
    [
        .target(name: "\(name)Feature", dependencies: core, path: "Sources/Features/\(name)", swiftSettings: strict),
        .testTarget(
            name: "\(name)FeatureTests",
            dependencies: [.target(name: "\(name)Feature"), "__Prefix__TestSupport"],
            path: "Tests/Features/\(name)Tests",
            swiftSettings: strict
        ),
        .testTarget(
            name: "\(name)FeatureSnapshots",
            dependencies: [.target(name: "\(name)Feature"), "__Prefix__TestSupport"],
            path: "Tests/Features/\(name)Snapshots",
            swiftSettings: strict
        ),
    ]
}

let package = Package(
    name: "Modules",
    defaultLocalization: "en",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "Core", targets: ["Core"]),
        .library(name: "DesignSystem", targets: ["DesignSystem"]),
        .library(name: "AppShell", targets: ["AppShell"]),
    ] + features.map { .library(name: "\($0)Feature", targets: ["\($0)Feature"]) },
    targets: [
        // The app's services features are given (AppEnvironment), and the code generated from shared/:
        // copy (Resources), test IDs and configuration.
        .target(name: "Core", resources: [.process("Resources")], swiftSettings: strict),
        .testTarget(name: "CoreTests", dependencies: ["Core"], swiftSettings: strict),
        // Design tokens generated from the RN theme, and the shared views built on them.
        .target(name: "DesignSystem", dependencies: ["Core"], swiftSettings: strict),
        // The parity probe, debug builds only: what `rn2native parity` reads and seeds.
        .target(name: "Probe", dependencies: ["Core"], swiftSettings: strict),
        .testTarget(name: "ProbeTests", dependencies: ["Probe"], swiftSettings: strict),
        .target(
            name: "AppShell",
            dependencies: core + ["Probe"] + features.map { .target(name: "\($0)Feature") },
            swiftSettings: strict
        ),
        .testTarget(name: "AppShellTests", dependencies: ["AppShell"], swiftSettings: strict),
        // Helpers for feature tests: renders screens (`rn2native feature render`) and drives models
        // (`rn2native feature drive`).
        .target(name: "__Prefix__TestSupport", dependencies: core, swiftSettings: strict),
    ] + featureTargets
)
