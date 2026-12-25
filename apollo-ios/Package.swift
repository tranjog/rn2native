// swift-tools-version:6.1
// Apollo iOS codegen, pinned to the Apollo iOS runtime version in ios/Modules/Package.swift.
// Run through rn2native gen, not directly.
import PackageDescription

let package = Package(
    name: "rn2native-apollo-ios",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(url: "https://github.com/apollographql/apollo-ios-codegen.git", exact: "2.5.0"),
    ],
    targets: [
        .executableTarget(
            name: "rn2native-apollo-ios",
            dependencies: [.product(name: "ApolloCodegenLib", package: "apollo-ios-codegen")]
        ),
    ]
)
