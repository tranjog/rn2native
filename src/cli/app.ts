// rn2native app build|install|seed|launch (sign-in: signin.ts) and rn2native probe pull (tooling-contract.md §2).
//
// Native builds go to ios/build/rn2native/ and Android's own build directory; each build is recorded in
// evidence/.rn2native/builds/ so `app install` knows what to put on the device. The RN reference's E2E
// builds come from the RN checkout (`rn_checkout` in .rn2native/config.json) at the commit reference/rn
// pins: its own build is reused when it's newer than that checkout, or made as a Release build (its own
// `e2e` build type on Android when it has one), with the environment `rn_build_env` sets.

import { json } from "../generators/lib.ts";
import { TRACE_FILES } from "../parity/network.ts";
import { PROBE_KEYS, probeSettings, probeTrace, readProbe } from "../parity/probe.ts";
import { parseMocks, seedDevice } from "../parity/seed.ts";
import { sandboxFor } from "../storage/sandbox.ts";
import { appIdentity, iosProduct } from "../app.ts";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { accountSecrets, redact } from "./account.ts";
import { LaunchUnset, rootTestIds } from "../launch.ts";
import { appId, adb, checkLock, deviceDir, platformOf, readInstalled, rel, simctl, toolId, writeInstalled } from "./device.ts";
import { runMaestro } from "./flow.ts";
import { parseKotlinCompile, parseSwiftCompile } from "./parse.ts";
import { type Failure, type Result, Stop, UsageError, result } from "./result.ts";
import { ROOT, type Run, config, parseArgs, platformArg, run, stamp, writeArtifact } from "./util.ts";
import { requireInjected } from "./secrets.ts";
import { signIn } from "./signin.ts";
import { mainRoot } from "./worktree.ts";
import { tool } from "../home.ts";

type App = "rn" | "native";
type Variant = "e2e" | "release";
type Build = { platform: string; app: App; variant: Variant; path: string; commit: string; built_at: string };

const RN = "reference/rn";
const buildFile = (platform: string, app: App, variant: Variant) => join(mainRoot(), "evidence/.rn2native/builds", `${platform}-${app}-${variant}.json`);

const appArg = (value: string | undefined): App => {
  if (value !== "rn" && value !== "native") throw new UsageError("--app must be rn or native");
  return value;
};

const tail = (step: Run) => (step.missing ? "command not found" : step.timedOut ? "timed out" : (step.stderr || step.stdout).trim().split("\n").slice(-3).join(" "));

// --- build --------------------------------------------------------------------------------

/** Where each native build puts the installable app. */
export const nativeArtifact = (platform: string, variant: Variant) =>
  platform === "ios"
    ? `ios/build/rn2native/${variant}/Build/Products/${variant === "e2e" ? "Debug" : "Release"}-iphonesimulator/${iosProduct()}.app`
    : `android/app/build/outputs/apk/${variant === "e2e" ? "debug" : "release"}/app-${variant === "e2e" ? "debug" : "release-unsigned"}.apk`;

/**
 * `root` is the checkout to build: the gates pass the feature's worktree, since `rn2native run` starts its
 * agents from the main checkout, whose ROOT has none of the feature (#116).
 */
export const build = (args: string[], root = ROOT): Result => {
  const { options } = parseArgs(args, ["platform", "app", "variant"]);
  const [platform] = platformArg(options.platform);
  const app = appArg(options.app);
  const variant = options.variant;
  if (variant !== "e2e" && variant !== "release") throw new UsageError("--variant must be e2e or release");
  if (app === "rn") return rnBuild(platform, variant);
  // An app built without the injected values runs, but silently lacks the SDKs and requests those values unlock (#40).
  requireInjected(platform, { root });
  const dir = join("evidence/app", `${stamp()}-${platform}-${variant}`);
  // E2E builds are debuggable (Android's run-as needs it) and carry the parity probe once the app has one.
  const env = { ...process.env, ...(variant === "e2e" ? { E2E: "1" } : {}) };
  let step: Run;
  let failures: Failure[];
  if (platform === "ios") {
    // Xcode lists the synced folder's files before its build phases run, so files the "Sync shared
    // assets" phase creates only reach the next build. Sync first, as `rn2native ci` does.
    const sync = run(tool("gen"), ["assets", "ios", "ios/Generated"], { cwd: root, timeoutMinutes: 5 });
    if (sync.status !== 0) throw new Stop("INFRA", { id: "asset-sync-failed", message: `rn2native gen assets ios failed: ${tail(sync)}` });
    step = run(
      "xcodebuild",
      ["-project", appIdentity().ios.project, "-scheme", appIdentity().ios.scheme, "-configuration", variant === "e2e" ? "Debug" : "Release", "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", `ios/build/rn2native/${variant}`, "build"],
      { cwd: root, env, timeoutMinutes: config().build_timeout_minutes },
    );
    failures = parseSwiftCompile(`${step.stdout}\n${step.stderr}`);
  } else {
    step = run("./gradlew", ["--console=plain", "-q", `:app:assemble${variant === "e2e" ? "Debug" : "Release"}`], { cwd: join(root, "android"), env, timeoutMinutes: config().build_timeout_minutes });
    failures = parseKotlinCompile(`${step.stdout}\n${step.stderr}`);
  }
  const log = rel(writeArtifact(join(root, dir, "build.log"), `${step.stdout}\n--- stderr ---\n${step.stderr}`));
  const path = nativeArtifact(platform, variant);
  if (step.status !== 0 || !existsSync(join(root, path))) {
    const all = (failures.length ? failures : [{ id: "build-failed", message: `build failed: ${tail(step)}` }]).map((f) => ({ ...f, artifact: log }));
    // A build that fails with no changed sources is the toolchain's problem, not the code's (§1).
    return result("app build", sourcesChanged(platform, root) ? "FAIL" : "INFRA", all, { platform, app, variant }, { artifacts: dir });
  }
  // The bundled content export, for a project that has one (shared/content), which the app checks at launch.
  const manifest =
    !existsSync(join(root, "shared/content/manifest.json")) ||
    (platform === "ios" ? existsSync(join(root, path, "content_manifest.json")) : run("unzip", ["-l", join(root, path), "assets/content/manifest.json"], { timeoutMinutes: 1 }).status === 0);
  if (!manifest) return result("app build", "FAIL", [{ id: "content-missing", message: `${path} has no bundled content manifest (shared/content)`, artifact: log }], { platform, app, variant }, { artifacts: dir });
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: root, timeoutMinutes: 1 }).stdout.trim();
  const record: Build = { platform, app, variant, path: join(root, path), commit, built_at: new Date().toISOString() };
  writeArtifact(buildFile(platform, app, variant), JSON.stringify(record, null, 2));
  return result("app build", "PASS", [], { platform, app, variant, path, commit }, { artifacts: dir });
};

/**
 * The RN checkout's Android reference build: the app's own `e2e` build type when its
 * android/app/build.gradle declares one, else Release (the JS bundled in, signed as the app's
 * Gradle file says).
 */
/**
 * A Gradle init script that makes the RN app's Release build debuggable, so `run-as` can read its
 * parity probe; React Native still bundles the JS, as it decides by variant name. An app's own `e2e`
 * build type is left as the app made it.
 */
export const DEBUGGABLE_RELEASE = `// rn2native: the RN reference's Release build, debuggable so its parity probe can be read (run-as).
allprojects {
    pluginManager.withPlugin("com.android.application") {
        extensions.getByName("androidComponents").finalizeDsl { android ->
            android.buildTypes.getByName("release").debuggable = true
        }
    }
}
`;

export const rnAndroidBuildType = (gradle: string): "e2e" | "release" => (/buildTypes\s*\{[\s\S]*?\b(create\(\s*"e2e"\s*\)|e2e\s*\{)/.test(gradle) ? "e2e" : "release");
export const rnAndroidApk = (type: "e2e" | "release") => `android/app/build/outputs/apk/${type}/app-${type}.apk`;

/** How the RN checkout's dependencies install, by its lockfile (here or at the repository's top). */
export const rnInstallCommand = (files: (name: string) => boolean): [string, string[]] => {
  if (files("yarn.lock")) return ["yarn", ["install", "--frozen-lockfile"]];
  if (files("pnpm-lock.yaml")) return ["pnpm", ["install", "--frozen-lockfile"]];
  if (files("bun.lock") || files("bun.lockb")) return ["bun", ["install", "--frozen-lockfile"]];
  if (files("package-lock.json")) return ["npm", ["ci", "--no-audit", "--no-fund"]];
  return ["npm", ["install", "--no-audit", "--no-fund"]];
};
/** The RN checkout's iOS E2E build of `scheme`. */
export const rnIosE2eApp = (scheme: string) => `ios/build/e2e/Build/Products/Release-iphonesimulator/${scheme}.app`;

/**
 * The RN app's iOS scheme: `rn_ios_scheme` in .rn2native/config.json, else the name of the one
 * `ios/*.xcworkspace` (a React Native app's workspace, scheme and app share its name). Null when
 * neither settles it.
 */
export const rnIosScheme = (checkout: string, configured = config().rn_ios_scheme): string | null => {
  if (configured) return configured;
  const ios = join(checkout, "ios");
  const workspaces = existsSync(ios) ? readdirSync(ios).filter((name) => name.endsWith(".xcworkspace")) : [];
  return workspaces.length === 1 ? workspaces[0].replace(/\.xcworkspace$/, "") : null;
};

/**
 * The iOS 27 SDK stops an app at launch unless it adopts the UIScene lifecycle, and React Native
 * (0.83, Expo 55) doesn't yet. For the reference build only, rn2native adds a scene delegate that
 * moves the app delegate's window into the scene, to the AppDelegate file (no project file change)
 * and Info.plist, and puts both files back after the build. An app that declares its own scene
 * manifest, or a build with an older SDK, is left as it is.
 */
export const SCENE_DELEGATE = "RN2NativeSceneDelegate";
export const needsSceneShim = (infoPlist: string, sdkVersion: string) => Number(sdkVersion.split(".")[0]) >= 27 && !infoPlist.includes("UIApplicationSceneManifest");

export const withSceneManifest = (infoPlist: string): string => {
  const manifest = `\t<key>UIApplicationSceneManifest</key>
\t<dict>
\t\t<key>UIApplicationSupportsMultipleScenes</key>
\t\t<false/>
\t\t<key>UISceneConfigurations</key>
\t\t<dict>
\t\t\t<key>UIWindowSceneSessionRoleApplication</key>
\t\t\t<array>
\t\t\t\t<dict>
\t\t\t\t\t<key>UISceneConfigurationName</key>
\t\t\t\t\t<string>Default Configuration</string>
\t\t\t\t\t<key>UISceneDelegateClassName</key>
\t\t\t\t\t<string>${SCENE_DELEGATE}</string>
\t\t\t\t</dict>
\t\t\t</array>
\t\t</dict>
\t</dict>
`;
  const end = infoPlist.lastIndexOf("</dict>");
  if (end < 0) throw new Error("Info.plist has no top-level dict");
  return `${infoPlist.slice(0, end)}${manifest}${infoPlist.slice(end)}`;
};

/** The AppDelegate source with the scene delegate appended, in its language (`.swift`, else Objective-C). */
export const withSceneDelegate = (source: string, file: string): string =>
  file.endsWith(".swift")
    ? `import UIKit\n${source}
// rn2native: UIScene adoption for the reference build (iOS 27 SDK); not part of the app.
@objc(${SCENE_DELEGATE})
final class ${SCENE_DELEGATE}: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
    guard let windowScene = scene as? UIWindowScene, let appWindow = UIApplication.shared.delegate?.window ?? nil else { return }
    appWindow.windowScene = windowScene
    window = appWindow
    appWindow.makeKeyAndVisible()
  }
}
`
    : `${source}
// rn2native: UIScene adoption for the reference build (iOS 27 SDK); not part of the app.
@interface ${SCENE_DELEGATE} : UIResponder <UIWindowSceneDelegate>
@property (nonatomic, strong) UIWindow *window;
@end

@implementation ${SCENE_DELEGATE}
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)connectionOptions
{
  id<UIApplicationDelegate> delegate = UIApplication.sharedApplication.delegate;
  UIWindow *appWindow = [delegate respondsToSelector:@selector(window)] ? delegate.window : nil;
  if (![scene isKindOfClass:[UIWindowScene class]] || appWindow == nil) return;
  appWindow.windowScene = (UIWindowScene *)scene;
  self.window = appWindow;
  [appWindow makeKeyAndVisible];
}
@end
`;

/** The app target's Info.plist and AppDelegate in ios/: under ios/<scheme>/ first, else the only ones outside Pods and build output. */
export const rnIosAppFiles = (ios: string, scheme: string): { plist: string; delegate: string } | null => {
  const found = (names: string[]) => {
    const own = names.map((name) => join(ios, scheme, name)).find((path) => existsSync(path));
    if (own) return own;
    const hits: string[] = [];
    const walk = (dir: string, depth: number) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (depth < 3 && !["Pods", "build", "node_modules"].includes(name) && !/\.(xcodeproj|xcworkspace|xcassets|app)$/.test(name)) walk(path, depth + 1);
        } else if (names.includes(name)) hits.push(path);
      }
    };
    walk(ios, 0);
    return hits.length === 1 ? hits[0] : null;
  };
  const plist = found(["Info.plist"]);
  const delegate = found(["AppDelegate.swift", "AppDelegate.mm", "AppDelegate.m"]);
  return plist && delegate ? { plist, delegate } : null;
};

/**
 * Whether a build in the RN checkout can be reused: made after HEAD last moved (the checkout of the
 * pinned commit), from a clean tree, so it was built from that commit. Times in seconds.
 */
export const rnBuildCurrent = (builtAt: number | null, headMovedAt: number) => builtAt !== null && builtAt > headMovedAt;

/** When the checkout's HEAD last moved (its newest reflog entry), else its commit's time. */
const headMovedAt = (checkout: string): number => {
  const moved = run("git", ["-C", checkout, "log", "-g", "-1", "--format=%gd", "--date=unix", "HEAD"], { timeoutMinutes: 1 }).stdout.match(/@\{(\d+)\}/);
  return moved ? Number(moved[1]) : Number(run("git", ["-C", checkout, "log", "-1", "--format=%ct", "HEAD"], { timeoutMinutes: 1 }).stdout.trim());
};

const rnBuild = (platform: string, variant: Variant): Result => {
  if (variant !== "e2e")
    throw new Stop("BLOCKED", { id: "not-implemented", message: `rn2native builds only the RN reference builds (--variant e2e); make the RN ${platform} ${variant} build the app's own way` });
  const setting = process.env.RN2NATIVE_RN_CHECKOUT ?? config().rn_checkout;
  const checkout = setting ? resolve(mainRoot(), setting) : null;
  if (!checkout || !existsSync(join(checkout, "package.json")))
    throw new Stop("BLOCKED", { id: "rn-checkout-missing", message: `no RN checkout at ${checkout ?? "(rn_checkout unset in .rn2native/config.json)"}: clone the RN repo there, or set RN2NATIVE_RN_CHECKOUT` });
  const timeout = config().build_timeout_minutes;
  const top = run("git", ["-C", checkout, "rev-parse", "--show-toplevel"], { timeoutMinutes: 1 }).stdout.trim() || checkout;
  if (!existsSync(join(checkout, "node_modules"))) {
    const [tool, args] = rnInstallCommand((name) => existsSync(join(checkout, name)) || existsSync(join(top, name)));
    const deps = run(tool, args, { cwd: checkout, timeoutMinutes: timeout });
    if (deps.status !== 0) throw new Stop("INFRA", { id: "build-failed", message: `${tool} ${args.join(" ")} in ${checkout} failed: ${tail(deps)}` });
  }
  // An Expo app without native folders (managed, or ignored in git): generate them, as `expo run` would.
  const pkg = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  const expo = Boolean(pkg.dependencies?.expo ?? pkg.devDependencies?.expo);
  if (expo && !existsSync(join(checkout, platform === "ios" ? "ios" : "android/gradlew"))) {
    const prebuild = run("npx", ["expo", "prebuild", "--no-install", "--platform", platform], { cwd: checkout, env: { ...process.env, CI: "1" }, timeoutMinutes: timeout });
    if (prebuild.status !== 0) throw new Stop("INFRA", { id: "build-failed", message: `expo prebuild in ${checkout} failed: ${tail(prebuild)}` });
  }
  if (platform === "ios" && existsSync(join(checkout, "ios/Podfile")) && !existsSync(join(checkout, "ios/Pods"))) {
    const pods = run("pod", ["install"], { cwd: join(checkout, "ios"), timeoutMinutes: timeout });
    if (pods.status !== 0) throw new Stop("INFRA", { id: "build-failed", message: `pod install in ${join(checkout, "ios")} failed: ${tail(pods)}` });
  }
  if (!existsSync(join(checkout, platform === "ios" ? "ios" : "android/gradlew")))
    throw new Stop("BLOCKED", { id: "rn-native-missing", message: `${checkout} has no ${platform === "ios" ? "ios/" : "android/"} project, and isn't an Expo app rn2native can generate one for` });
  const scheme = platform === "ios" ? rnIosScheme(checkout) : null;
  if (platform === "ios" && (!scheme || !existsSync(join(checkout, "ios", `${scheme}.xcworkspace`))))
    throw new Stop("BLOCKED", { id: "rn-ios-scheme", message: `can't tell the RN app's iOS workspace in ${join(checkout, "ios")}: set rn_ios_scheme in .rn2native/config.json` });
  const pinned = run("git", ["ls-tree", "HEAD", RN], { cwd: mainRoot(), timeoutMinutes: 1 }).stdout.trim().split(/\s+/)[2];
  const head = run("git", ["-C", checkout, "rev-parse", "HEAD"], { timeoutMinutes: 1 }).stdout.trim();
  if (!pinned || head !== pinned)
    throw new Stop("BLOCKED", { id: "rn-checkout-mismatch", message: `${checkout} is at ${head.slice(0, 7)}, but ${RN} pins ${pinned?.slice(0, 7)}: check that commit out there` });
  // Changes to tracked files only: an install's lockfile or generated native folders don't change the commit's code.
  if (run("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=no"], { timeoutMinutes: 1 }).stdout.trim())
    throw new Stop("BLOCKED", { id: "rn-checkout-dirty", message: `${checkout} has local changes; the reference is built from the pinned commit only` });
  const gradleFile = ["android/app/build.gradle", "android/app/build.gradle.kts"].map((f) => join(checkout, f)).find((f) => existsSync(f));
  const buildType = rnAndroidBuildType(gradleFile ? readFileSync(gradleFile, "utf8") : "");
  const apk = join(checkout, scheme ? rnIosE2eApp(scheme) : rnAndroidApk(buildType));
  const dir = join("evidence/app", `${stamp()}-${platform}-rn-e2e`);
  // An .app is a folder whose mtime needn't move on a rebuild: its executable's does.
  const built = scheme ? join(apk, scheme) : apk;
  const reused = rnBuildCurrent(existsSync(built) ? statSync(built).mtimeMs / 1000 : null, headMovedAt(checkout));
  let sceneShim = false;
  if (!reused) {
    // Release builds, with what the project sets for its reference builds (rn_build_env, e.g. a flag that turns its parity probe on).
    const env = { ...process.env, ...(config().rn_build_env ?? {}) };
    const restore: Array<[string, string]> = [];
    if (platform === "ios") {
      const files = rnIosAppFiles(join(checkout, "ios"), scheme!);
      const sdk = run("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-version"], { timeoutMinutes: 1 }).stdout.trim();
      if (files && needsSceneShim(readFileSync(files.plist, "utf8"), sdk)) {
        for (const path of [files.plist, files.delegate]) restore.push([path, readFileSync(path, "utf8")]);
        writeFileSync(files.plist, withSceneManifest(restore[0][1]));
        writeFileSync(files.delegate, withSceneDelegate(restore[1][1], files.delegate));
        sceneShim = true;
      }
    }
    let step: ReturnType<typeof run>;
    try {
      step =
        platform === "ios"
          ? run(
              "xcodebuild",
              ["-workspace", `${scheme}.xcworkspace`, "-scheme", scheme!, "-configuration", "Release", "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", "build/e2e", "build"],
              { cwd: join(checkout, "ios"), env, timeoutMinutes: config().build_timeout_minutes * 2 },
            )
          : run(
              "./gradlew",
              [
                "--console=plain",
                "-q",
                ...(buildType === "e2e" ? [] : ["--init-script", writeArtifact(join(ROOT, dir, "debuggable-release.gradle"), DEBUGGABLE_RELEASE)]),
                `:app:assemble${buildType === "e2e" ? "E2e" : "Release"}`,
              ],
              { cwd: join(checkout, "android"), env, timeoutMinutes: config().build_timeout_minutes },
            );
    } finally {
      for (const [path, text] of restore) writeFileSync(path, text);
    }
    const log = rel(writeArtifact(join(ROOT, dir, "build.log"), `${step.stdout}\n--- stderr ---\n${step.stderr}`));
    // The RN code is frozen: a failing reference build is the toolchain's problem.
    if (step.status !== 0 || !existsSync(built)) return result("app build", "INFRA", [{ id: "build-failed", message: `RN build failed: ${tail(step)}`, artifact: log }], { platform, app: "rn", variant }, { artifacts: dir });
  }
  const record: Build = { platform, app: "rn", variant, path: apk, commit: pinned, built_at: new Date(statSync(built).mtimeMs).toISOString() };
  writeArtifact(buildFile(platform, "rn", variant), JSON.stringify(record, null, 2));
  return result("app build", "PASS", [], { platform, app: "rn", variant, path: apk, commit: pinned, built_at: record.built_at, reused, ...(sceneShim ? { scene_shim: true } : {}) }, { artifacts: reused ? null : dir });
};

export const sourcesChanged = (platform: string, root = ROOT) =>
  run("git", ["status", "--porcelain", "--", platform === "ios" ? "ios" : "android", "shared"], { cwd: root, timeoutMinutes: 1 }).stdout.trim() !== "" ||
  run("git", ["diff", "--quiet", "main...HEAD", "--", platform === "ios" ? "ios" : "android", "shared"], { cwd: root, timeoutMinutes: 1 }).status !== 0;

// --- install ------------------------------------------------------------------------------

export const install = (args: string[]): Result => {
  const { options, flags } = parseArgs(args, ["device", "app", "transition", "variant"], ["replace"]);
  const usage = "rn2native app install --device <id> --app rn|native --transition fresh|over-top [--variant e2e|release] [--replace]";
  if (!options.device) throw new UsageError(usage);
  const app = appArg(options.app);
  const transition = options.transition;
  if (transition !== "fresh" && transition !== "over-top") throw new UsageError(`--transition is required: fresh or over-top\n${usage}`);
  const variant = (options.variant ?? "e2e") as Variant;
  if (variant !== "e2e" && variant !== "release") throw new UsageError("--variant must be e2e or release");
  const id = options.device;
  checkLock(id);
  const platform = platformOf(id);
  const file = buildFile(platform, app, variant);
  if (!existsSync(file)) throw new Stop("BLOCKED", { id: "app-unbuilt", message: `no ${app} ${variant} build for ${platform}: rn2native app build --platform ${platform} --app ${app} --variant ${variant}` });
  const built: Build = JSON.parse(readFileSync(file, "utf8"));
  if (!existsSync(built.path)) throw new Stop("BLOCKED", { id: "app-unbuilt", message: `${built.path} is gone; build again` });
  const target = toolId(id);
  // An app rn2native didn't install may be someone's RN reference build: replacing it needs --replace.
  if (!readInstalled(id) && !flags.has("replace") && isInstalled(platform, target))
    throw new Stop("BLOCKED", { id: "unknown-app", message: `${id} has an app with this bundle id that rn2native didn't install (it may be the RN reference build); pass --replace to replace it` });
  // Only `fresh` removes data. `over-top` never uninstalls or clears: it's the store update path.
  let step: Run;
  if (platform === "ios") {
    if (transition === "fresh") simctl(["uninstall", target, appId("ios")], 1);
    step = simctl(["install", target, built.path], 5);
  } else {
    if (transition === "fresh") adb(target, ["uninstall", appId("android")], 1);
    step = adb(target, ["install", ...(transition === "over-top" ? ["-r"] : []), built.path], 5);
  }
  if (step.status !== 0 || /Failure/.test(step.stdout)) throw new Stop("INFRA", { id: "install-failed", message: `install failed: ${tail(step)}` });
  writeInstalled(id, { app, variant, path: built.path, installed_at: new Date().toISOString() });
  return result("app install", "PASS", [], { device: id, app, variant, transition, commit: built.commit });
};

export const isInstalled = (platform: string, target: string) =>
  platform === "ios" ? simctl(["get_app_container", target, appId("ios")], 0.5).status === 0 : adb(target, ["shell", "pm", "path", appId("android")], 0.5).stdout.includes("package:");

// --- seed ---------------------------------------------------------------------------------

export type SeedOptions = { merge?: boolean; clock?: string; access?: string; backup?: string };

/** Seeds shared/e2e/fixtures/<name>.json (parity/seed.ts); returns a failure or null. */
export const seedFixture = (id: string, fixture: string, options: SeedOptions, dir: string): Failure | null => {
  const path = join(ROOT, "shared/e2e/fixtures", `${fixture}.json`);
  if (!/^[a-z0-9-]+$/.test(fixture) || !existsSync(path)) return { id: "seed-failed", message: `no fixture shared/e2e/fixtures/${fixture}.json` };
  try {
    const control = { clock: options.clock, mocks: parseMocks({ access: options.access, backup: options.backup }) };
    const seeded = seedDevice(sandboxFor(id), JSON.parse(readFileSync(path, "utf8")), { merge: options.merge ?? false, control });
    writeArtifact(join(ROOT, dir, "seed.json"), `${JSON.stringify({ fixture, ...seeded }, null, 2)}\n`);
    return null;
  } catch (error) {
    return { id: "seed-failed", message: `seeding ${fixture} failed: ${redact((error as Error).message, accountSecrets())}` };
  }
};

const seed = (args: string[]): Result => {
  const { options, flags } = parseArgs(args, ["device", "fixture", "clock", "access", "backup"], ["merge"]);
  if (!options.device || !options.fixture) throw new UsageError("rn2native app seed --device <id> --fixture <name> [--merge] [--clock <iso>] [--access <level|json>] [--backup empty]");
  if (options.clock && Number.isNaN(Date.parse(options.clock))) throw new UsageError("--clock must be an ISO date-time");
  checkLock(options.device);
  const dir = join(deviceDir(options.device), `${stamp()}-seed`);
  const failure = seedFixture(options.device, options.fixture, { merge: flags.has("merge"), clock: options.clock, access: options.access, backup: options.backup }, dir);
  if (failure) throw new Stop("INFRA", failure);
  return result("app seed", "PASS", [], { device: options.device, fixture: options.fixture, merge: flags.has("merge"), clock: options.clock ?? null }, { artifacts: dir });
};

// --- launch -------------------------------------------------------------------------------

/** A flow that starts the app and waits for any root test ID (Maestro ids are regular expressions, so each is escaped; YAML single quotes keep the backslashes). */
export const launchFlow = (appId: string, rootIds: string[], seconds = 120) =>
  `appId: ${appId}\n---\n- launchApp:\n    stopApp: true\n- extendedWaitUntil:\n    visible:\n      id: '${rootIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|").replaceAll("'", "''")}'\n    timeout: ${seconds * 1000}\n`;

const launch = (args: string[]): Result => {
  const { options } = parseArgs(args, ["device"]);
  if (!options.device) throw new UsageError("rn2native app launch --device <id>");
  checkLock(options.device);
  const dir = join(deviceDir(options.device), `${stamp()}-launch`);
  const flow = join(ROOT, dir, "launch.yaml");
  let rootIds: string[];
  try {
    rootIds = rootTestIds();
  } catch (error) {
    if (error instanceof LaunchUnset) throw new Stop("BLOCKED", { id: "launch-unset", message: error.message });
    throw error;
  }
  writeArtifact(flow, launchFlow(appId(platformOf(options.device)), rootIds));
  const outcome = runMaestro(options.device, flow, dir);
  const failures = outcome.failures.map((f) => (f.id === "flow-failed" ? { ...f, id: "launch-failed", message: `no root test ID (${rootIds.join(", ")}) appeared: ${f.message}` } : f));
  return result("app launch", outcome.status, failures, { device: options.device, seconds: outcome.seconds }, { artifacts: dir });
};

// --- probe --------------------------------------------------------------------------------

const probePull = (args: string[]): Result => {
  const [sub, ...rest] = args;
  const { options } = parseArgs(rest, ["device", "app"]);
  if (sub !== "pull" || !options.device) throw new UsageError("rn2native probe pull --device <id> --app rn|native");
  const app = appArg(options.app);
  checkLock(options.device);
  const dir = join(deviceDir(options.device), `${stamp()}-probe-${app}`);
  const records = readProbe(sandboxFor(options.device), probeSettings()[app]);
  if (!records[PROBE_KEYS.state])
    throw new Stop("INFRA", { id: "probe-empty", message: `the ${app} app has no probe records: is it an E2E build, launched since seeding? (docs/parity-probe.md)` });
  // The probe records the app's state and network requests; tokens are redacted before anything reads them.
  const secrets = accountSecrets();
  const trace = probeTrace(records);
  writeArtifact(join(ROOT, dir, "state.json"), redact(json(JSON.parse(records[PROBE_KEYS.state])).toString("utf8"), secrets));
  writeArtifact(join(ROOT, dir, TRACE_FILES[0]), redact(trace.length ? `${trace.join("\n")}\n` : "", secrets));
  return result("probe pull", "PASS", [], { device: options.device, app, state: join(dir, "state.json"), trace: join(dir, TRACE_FILES[0]) }, { artifacts: dir });
};

export const appCommand = (args: string[]): Result => {
  const [sub, ...rest] = args;
  const commands: Record<string, (a: string[]) => Result> = { build, install, seed, launch, "sign-in": signIn };
  if (!commands[sub]) throw new UsageError("rn2native app build|install|seed|launch|sign-in");
  return commands[sub](rest);
};

export { probePull as probe };
