// rn2native new: the native projects a port starts from (tooling-contract.md §2), from skeleton/<platform>/,
// named from .rn2native/config.json "app". After `init` and `sync-reference`:
//
//   rn2native new [--platform ios|android|both] [--dry-run]
//
// A file the project already has is kept, never replaced. Then the platform generators fill in
// what comes from shared/ (copy, test IDs, tokens, config), so the projects build as written.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import { appIdentity, codePrefix, dataSettings, iosProduct, packagePath, androidAppPackage, secretsSettings } from "../app.ts";
import { ROOT, TOOL, configFile, tool } from "../home.ts";
import { applyCiMode, ciMode } from "./ci-setup.ts";
import { type Result, Stop, UsageError, result } from "./result.ts";
import { type Run, parseArgs, run } from "./util.ts";

/** Why a step failed: its error line when it threw one (a stack trace's last lines say nothing), else its last lines. */
const tail = (step: Run) => {
  if (step.missing) return "command not found";
  if (step.timedOut) return "timed out";
  const lines = (step.stderr || step.stdout).trim().split("\n");
  return lines.find((line) => /^\w*Error: /.test(line)) ?? lines.slice(-3).join(" ");
};

export const SKELETON = join(TOOL, "skeleton");
type Platform = "ios" | "android";

/** The screen a new install opens on: the RN app's signed-out launch screen, else its signed-in one. */
export const launchRoute = (path = configFile("config.json")): string => {
  const config = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { launch?: Record<string, { screen?: string }> }) : {};
  return config.launch?.["signed-out"]?.screen ?? config.launch?.["signed-in"]?.screen ?? "";
};

/** The skeleton's placeholders, from the app's identity. Longer keys first: one may contain another. */
export const skeletonValues = (app = appIdentity(), prefix = codePrefix(app), launch = launchRoute(), dataModule = dataSettings().android_module, secrets = secretsSettings().prefix) => {
  const project = basename(app.ios.project, ".xcodeproj");
  if (dirname(app.ios.project) !== "ios" || !app.ios.project.endsWith(".xcodeproj"))
    throw new Stop("INVALID", { id: "ios-project", message: `app.ios.project "${app.ios.project}" must be ios/<Name>.xcodeproj` });
  if (iosProduct(app) !== app.ios.scheme)
    throw new Stop("INVALID", { id: "ios-product", message: `the skeleton's app is named after its scheme: drop app.ios.product or make it "${app.ios.scheme}"` });
  const appPackage = androidAppPackage(app);
  return {
    __namespace_path__: packagePath(app.android.namespace),
    __app_package_path__: packagePath(appPackage),
    __app_package__: appPackage,
    __namespace__: app.android.namespace,
    __application_id__: app.android.application_id,
    __data_module_dir__: dataModule.slice(1).replaceAll(":", "/"),
    __data_module__: dataModule,
    __bundle_id__: app.ios.bundle_id,
    __launch_route__: launch,
    // The display name in an Android string resource, and in the Xcode project file.
    __AppNameXml__: app.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "\\'").replaceAll('"', '\\"').replace(/^@/, "\\@").replace(/^\?/, "\\?"),
    __AppName__: app.name.replaceAll("\\", "\\\\").replaceAll('"', '\\"'),
    __SECRETS__: secrets,
    __secrets_gradle__: secrets.toLowerCase(),
    __Project__: project,
    __Scheme__: app.ios.scheme,
    __Prefix__: prefix,
  };
};

const substitute = (text: string, values: Record<string, string>) => Object.entries(values).reduce((out, [key, value]) => out.replaceAll(key, value), text);

const filesIn = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesIn(path) : [path];
  });

/** The skeleton's files for `platform`: source → project-relative destination. */
/** The skeleton files for a platform, or for `common` (the tool pins every project has), with their destinations. */
/** npm leaves every `.gitignore` out of a package, so the skeleton keeps them as `gitignore` and `new` restores the dot. */
const GITIGNORE = /(^|\/)gitignore$/;

export const skeletonPlan = (platform: Platform | "common", values: Record<string, string>): Array<[string, string]> => {
  const dir = join(SKELETON, platform);
  return filesIn(dir)
    .filter((path) => basename(path) !== ".DS_Store")
    .map((source) => [source, substitute(relative(dir, source), values).replace(GITIGNORE, "$1.gitignore")]);
};

export const newProject = (args: string[]): Result => {
  const { options, flags } = parseArgs(args, ["platform"], ["dry-run"]);
  const platformArg = options.platform ?? "both";
  if (!["ios", "android", "both"].includes(platformArg)) throw new UsageError("rn2native new [--platform ios|android|both] [--dry-run]");
  const platforms: Platform[] = platformArg === "both" ? ["ios", "android"] : [platformArg as Platform];
  if (!existsSync(join(ROOT, "shared/test-ids/test-ids.json")))
    throw new Stop("BLOCKED", { id: "shared-missing", message: "shared/ isn't generated yet: git submodule update --init reference/rn, then rn2native sync-reference" });
  const values = skeletonValues();
  const written: string[] = [];
  const kept: string[] = [];
  for (const platform of ["common" as const, ...platforms])
    for (const [source, destination] of skeletonPlan(platform, values)) {
      const target = join(ROOT, destination);
      if (existsSync(target)) {
        kept.push(destination);
        continue;
      }
      written.push(destination);
      if (flags.has("dry-run")) continue;
      mkdirSync(dirname(target), { recursive: true });
      // Text files take the placeholders; binary ones (a Gradle wrapper jar) are copied as they are.
      const data = readFileSync(source);
      writeFileSync(target, data.includes(0) ? data : substitute(data.toString("utf8"), values));
      if (statSync(source).mode & 0o111) chmodSync(target, 0o755);
    }
  // Where the checks run (ci in .rn2native/config.json, local by default): the pre-push hook, a GitHub workflow or both.
  const checks = applyCiMode(ROOT, ciMode(ROOT), flags.has("dry-run"));
  written.push(...checks.written);
  const data = { platforms, written, kept, ci: ciMode(ROOT), launch_route: values.__launch_route__ || null };
  if (flags.has("dry-run")) return result("new", "PASS", [], data);
  // What the generators make from shared/: the copy, test IDs, tokens and config the skeleton's code uses.
  const gen = run(tool("gen"), platforms.map((p) => (p === "ios" ? "swift" : "kotlin")), { cwd: ROOT, timeoutMinutes: 10 });
  if (gen.status !== 0) return result("new", "FAIL", [{ id: "gen-failed", message: `rn2native gen failed: ${tail(gen)}` }], data);
  // Kotlin's import order depends on the app's package names, so ktlint orders the new files' imports.
  if (platforms.includes("android")) run(tool("lint"), ["kotlin", "--fix"], { cwd: ROOT, timeoutMinutes: 10 });
  return result("new", "PASS", [], {
    ...data,
    next: [
      ...(values.__launch_route__ ? [] : ["set launch in .rn2native/config.json: the skeleton opens on an empty route"]),
      "rn2native app build --platform <p> --app native --variant e2e, then rn2native scaffold apply feature <feature> --platform both",
      ...(ciMode(ROOT) === "local" ? ["the checks run locally, in the pre-push hook: to run them on GitHub Actions instead or as well, rn2native ci setup --mode github|both"] : []),
    ],
  });
};
