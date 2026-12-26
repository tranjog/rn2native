// rn2native init's analysis of an RN app (docs/init.md): what it is, what it's called, what it's
// built with. Every fact names the files it came from; what can't be settled from the source is a
// question for the owner, never a guess.

import { relative, resolve } from "node:path";

import { detectStorage, type StorageSettings } from "../storage/index.ts";
import { type IdentityFacts, detectIdentity } from "./identity.ts";
import { type Library, inventory, roles } from "./libraries.ts";
import { type NavigationFacts, detectNavigation } from "./navigation.ts";
import { type ProjectFacts, detectProject } from "./project.ts";
import { type Fact, type PackageJson, type Question, RnTree } from "./tree.ts";

export type Analysis = {
  schema: "rn2native-analysis/1";
  /** The RN app's package, relative to the directory the analysis is written in. */
  rn_root: string;
  project: ProjectFacts | null;
  identity: IdentityFacts;
  navigation: NavigationFacts | null;
  libraries: Library[];
  /** Dependencies with native code that rn2native's library table doesn't know. */
  unmapped: string[];
  stack: {
    navigation: string[];
    state: string[];
    data: string[];
    auth: string[];
    storage: Fact<StorageSettings | null> & { others: string[] };
  };
  /** What the port can't do yet, or must do by hand; not blocking. */
  notes: string[];
  questions: Question[];
};

/** Source folders: top-level folders of the app holding JS or TS sources. */
export const sourceDirs = (tree: RnTree): string[] => {
  const skip = new Set(["ios", "android", "node_modules", "assets", "__tests__", "e2e", "scripts", "patches", "docs", "public", "web"]);
  return tree
    .list()
    .filter((name) => !name.startsWith(".") && !skip.has(name) && tree.files(name, (path) => /\.[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path), 1).length > 0);
};

export const analyze = (rnPath: string, from = process.cwd()): Analysis => {
  const top = new RnTree(resolve(rnPath));
  const { facts: project, app, questions } = detectProject(top);
  const base: Analysis = {
    schema: "rn2native-analysis/1",
    rn_root: relative(from, app?.root ?? top.root) || ".",
    project,
    identity: {},
    navigation: null,
    libraries: [],
    unmapped: [],
    stack: { navigation: [], state: [], data: [], auth: [], storage: { value: null, from: [], others: [] } },
    notes: [],
    questions,
  };
  if (!app) return base;

  const identity = detectIdentity(app);
  const pkg = app.json<PackageJson>("package.json");
  const { libraries, unmapped } = inventory(pkg);
  const storage = detectStorage(pkg ?? {}, app.read("android", "gradle.properties") ?? "");
  const stores = libraries.filter((l) => l.category === "storage");
  const notes: string[] = [];
  for (const store of stores.filter((l) => !l.adapter && l.role !== "files"))
    notes.push(`${store.package} (${store.role}): rn2native can't read or seed it on a device yet; flows that depend on it need fixtures written another way`);
  if (unmapped.length) notes.push(`native dependencies rn2native doesn't know: ${unmapped.join(", ")}. Each needs a native counterpart (add a row to defaults/rn-libraries.json, or decide per feature)`);
  if (project?.kind.value === "expo-managed") notes.push("an Expo managed app has no ios/ or android/: run `npx expo prebuild` in the RN checkout before building the RN reference");
  const navigation = roles(libraries, "navigation");
  const screens = detectNavigation(app, sourceDirs(app), navigation);
  const data = roles(libraries, "data");

  return {
    ...base,
    identity: identity.facts,
    navigation: screens.facts,
    libraries,
    unmapped,
    stack: {
      navigation,
      state: roles(libraries, "state"),
      data,
      auth: roles(libraries, "auth"),
      storage: { value: storage, from: storage ? ["package.json", ...(storage.kind === "async-storage" ? ["android/gradle.properties"] : [])] : [], others: stores.filter((l) => !l.adapter).map((l) => l.package) },
    },
    notes,
    questions: [...questions, ...identity.questions, ...screens.questions],
  };
};

/** The data layer's API kind for config "data.api": GraphQL, REST, or both. */
export const dataApi = (data: string[]): "rest" | "graphql" | "both" => {
  const graphql = data.includes("graphql");
  const rest = data.includes("rest");
  return graphql && rest ? "both" : graphql ? "graphql" : "rest";
};
