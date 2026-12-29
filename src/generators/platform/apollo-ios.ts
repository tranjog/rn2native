// Apollo iOS codegen, for a GraphQL data layer only (index.ts leaves it out otherwise).
//
// rn2native doesn't ship Apollo. The first `rn2native gen apollo-ios` writes a small Swift package
// into the user's cache (cacheDir), depending on apollo-ios-codegen at the Apollo iOS version the
// project pins, and SwiftPM fetches and builds it there. The codegen must match the runtime the app
// links: they're released together, with the same version numbers.
import { dataSettings } from "../../app.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { ROOT } from "../lib.ts";

/** Where rn2native keeps what it builds for a project: `RN2NATIVE_CACHE`, else the user's cache folder. */
export const cacheDir = (env = process.env): string =>
  env.RN2NATIVE_CACHE ?? join(env.XDG_CACHE_HOME ?? join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache"), "rn2native");

const APOLLO_IOS = /(^|\/)apollo-ios(\.git)?\/?$/;

/**
 * The Apollo iOS version the project pins: `data.graphql.apollo_version` in its config, else the
 * apollo-ios pin in a Package.resolved under ios/ (SwiftPM writes it when the app adds Apollo).
 */
export const apolloVersion = (root: string, configured?: string): string => {
  if (configured) return configured;
  const ios = join(root, "ios");
  const resolvedFiles = existsSync(ios)
    ? readdirSync(ios, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name === "Package.resolved")
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !/\/(\.build|build|DerivedData)\//.test(path))
    : [];
  const versions = new Set(
    resolvedFiles.flatMap((path) =>
      (JSON.parse(readFileSync(path, "utf8")).pins ?? []).flatMap((pin: { identity?: string; location?: string; state?: { version?: string } }) =>
        (pin.identity === "apollo-ios" || APOLLO_IOS.test(pin.location ?? "")) && pin.state?.version ? [pin.state.version] : [],
      ),
    ),
  );
  if (versions.size === 1) return [...versions][0];
  throw new Error(
    versions.size
      ? `the project pins Apollo iOS at ${[...versions].join(" and ")}: pin one version, or set data.graphql.apollo_version in .rn2native/config.json`
      : "no Apollo iOS version found: add apollo-ios to the iOS package (its Package.resolved names the version), or set data.graphql.apollo_version in .rn2native/config.json",
  );
};

/** The Swift package that runs Apollo's codegen at `version`. */
export const codegenPackage = (version: string): Record<string, string> => ({
  "Package.swift": `// swift-tools-version:6.1
// Written by rn2native gen apollo-ios: Apollo iOS codegen ${version}, matching the app's Apollo iOS runtime.
import PackageDescription

let package = Package(
    name: "rn2native-apollo-ios",
    platforms: [.macOS(.v13)],
    dependencies: [
        .package(url: "https://github.com/apollographql/apollo-ios-codegen.git", exact: "${version}"),
    ],
    targets: [
        .executableTarget(
            name: "rn2native-apollo-ios",
            dependencies: [.product(name: "ApolloCodegenLib", package: "apollo-ios-codegen")]
        ),
    ]
)
`,
  "Sources/rn2native-apollo-ios/main.swift": `// rn2native-apollo-ios <apollo-codegen-config.json>
// Generates Swift from the config; relative paths resolve against the config file's directory.
import ApolloCodegenLib
import Foundation

let arguments = CommandLine.arguments
guard arguments.count == 2 else {
    FileHandle.standardError.write(Data("usage: rn2native-apollo-ios <apollo-codegen-config.json>\\n".utf8))
    exit(64)
}
let configURL = URL(fileURLWithPath: arguments[1]).standardizedFileURL
let configuration = try JSONDecoder().decode(ApolloCodegenConfiguration.self, from: Data(contentsOf: configURL))
try await ApolloCodegen.build(with: configuration, withRootURL: configURL.deletingLastPathComponent())
`,
});

/** The codegen package for `version` in the cache, written if it isn't there yet. */
const packageDir = (version: string): string => {
  const dir = join(cacheDir(), "apollo-ios-codegen", version);
  for (const [path, text] of Object.entries(codegenPackage(version))) {
    const full = join(dir, path);
    if (existsSync(full) && readFileSync(full, "utf8") === text) continue;
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
};

/** Builds the codegen (cached by SwiftPM) and runs it on a copy of the config that writes to a temp dir. */
const generate = (): Map<string, Buffer> => {
  const { ios_codegen_config, ios_output: OUTPUT, apollo_version } = dataSettings().graphql!;
  const CONFIG = join(ROOT, ios_codegen_config);
  const PACKAGE = packageDir(apolloVersion(ROOT, apollo_version));
  execFileSync("swift", ["build", "-c", "release", "--package-path", PACKAGE], { stdio: ["ignore", "ignore", "inherit"] });
  const binary = join(
    execFileSync("swift", ["build", "-c", "release", "--package-path", PACKAGE, "--show-bin-path"], { encoding: "utf8" }).trim(),
    "rn2native-apollo-ios",
  );
  const config = JSON.parse(readFileSync(CONFIG, "utf8"));
  const base = resolve(ROOT, "ios");
  const temp = mkdtempSync(join(tmpdir(), "rn2native-apollo-ios-"));
  try {
    config.input.schemaSearchPaths = config.input.schemaSearchPaths.map((path: string) => resolve(base, path));
    config.input.operationSearchPaths = config.input.operationSearchPaths.map((path: string) => resolve(base, path));
    config.output.schemaTypes.path = join(temp, "out");
    writeFileSync(join(temp, "config.json"), JSON.stringify(config));
    execFileSync(binary, [join(temp, "config.json")], { stdio: ["ignore", "ignore", "inherit"] });
    const out = join(temp, "out");
    const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    return new Map(
      files.map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [`${OUTPUT}/${relative(out, path)}`, readFileSync(path)];
      }),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

export const apolloIos = {
  get owns() {
    return [dataSettings().graphql!.ios_output];
  },
  generate,
};
