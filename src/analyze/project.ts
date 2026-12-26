// The kind of RN project: where the app package is (a monorepo's app workspace), Expo or bare, the
// React Native version and the language.

import { join } from "node:path";

import { type Fact, type PackageJson, type Question, RnTree, allDependencies } from "./tree.ts";

export type ProjectFacts = {
  /** The app package, relative to the given root ("." unless it's a monorepo). */
  app_root: Fact<string>;
  /** managed: no native folders (Expo generates them); prebuild: Expo with ios/ and android/; bare: plain RN. */
  kind: Fact<"expo-managed" | "expo-prebuild" | "bare">;
  react_native: Fact<string | null>;
  language: Fact<"typescript" | "javascript">;
};

const isApp = (pkg: PackageJson | null) => Boolean(allDependencies(pkg)["react-native"] || allDependencies(pkg).expo);

/** The workspace globs of a monorepo's root package. */
const workspaceGlobs = (pkg: PackageJson | null): string[] => (Array.isArray(pkg?.workspaces) ? pkg.workspaces : (pkg?.workspaces?.packages ?? []));

/**
 * The app package: the root when it depends on react-native or expo, else the one workspace that
 * does (only `dir/*` and plain-directory globs are followed).
 */
export const findAppRoot = (tree: RnTree): { root: string | null; candidates: string[] } => {
  const pkg = tree.json<PackageJson>("package.json");
  if (isApp(pkg)) return { root: ".", candidates: ["."] };
  const dirs = workspaceGlobs(pkg).flatMap((glob) => {
    const clean = glob.replace(/\/\*\*?$/, "");
    return glob.endsWith("*") ? tree.list(clean).map((name) => join(clean, name)) : [clean];
  });
  let candidates = dirs.filter((dir) => isApp(tree.json<PackageJson>(dir, "package.json")));
  // No workspaces naming it: an app in a folder of its own, one or two levels down (boilerplate/, apps/mobile/).
  if (!candidates.length) {
    const skip = new Set(["node_modules", "ios", "android", "docs", "test", "tests", "e2e", "scripts", "bin", "build", "dist"]);
    const level = (parent: string) => (parent ? tree.list(parent) : tree.list()).filter((name) => !name.startsWith(".") && !skip.has(name)).map((name) => (parent ? join(parent, name) : name));
    const first = level("");
    candidates = [...first, ...first.flatMap(level)].filter((dir) => isApp(tree.json<PackageJson>(dir, "package.json")));
  }
  return { root: candidates.length === 1 ? candidates[0] : null, candidates };
};

export const detectProject = (top: RnTree): { facts: ProjectFacts | null; app: RnTree | null; questions: Question[] } => {
  const found = findAppRoot(top);
  if (!found.root) {
    const message = found.candidates.length
      ? `several workspaces are React Native apps (${found.candidates.join(", ")}): name the one to port`
      : "no package.json here or in its workspaces depends on react-native or expo: point rn2native init at the RN app";
    return { facts: null, app: null, questions: [{ id: "app-root", key: "--rn <path>", message }] };
  }
  const app = found.root === "." ? top : new RnTree(join(top.root, found.root));
  const deps = allDependencies(app.json<PackageJson>("package.json"));
  const native = app.exists("ios") && app.exists("android");
  const kind = deps.expo ? (native ? "expo-prebuild" : "expo-managed") : "bare";
  const ts = app.exists("tsconfig.json") || Boolean(deps.typescript);
  return {
    app,
    questions: [],
    facts: {
      app_root: { value: found.root, from: ["package.json"] },
      kind: { value: kind, from: ["package.json", ...(native ? ["ios/", "android/"] : [])] },
      react_native: { value: deps["react-native"]?.replace(/^[\^~]/, "") ?? null, from: ["package.json"] },
      language: { value: ts ? "typescript" : "javascript", from: [app.exists("tsconfig.json") ? "tsconfig.json" : "package.json"] },
    },
  };
};
