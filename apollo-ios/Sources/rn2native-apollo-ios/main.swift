// rn2native-apollo-ios <apollo-codegen-config.json>
// Generates Swift from the config; relative paths resolve against the config file's directory.
import ApolloCodegenLib
import Foundation

let arguments = CommandLine.arguments
guard arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: rn2native-apollo-ios <apollo-codegen-config.json>\n".utf8))
    exit(64)
}
let configURL = URL(fileURLWithPath: arguments[1]).standardizedFileURL
let configuration = try JSONDecoder().decode(ApolloCodegenConfiguration.self, from: Data(contentsOf: configURL))
try await ApolloCodegen.build(with: configuration, withRootURL: configURL.deletingLastPathComponent())
