// rn2native init's analysis of an RN app (docs/init.md): what it is, what it's called, what it's
// built with. Every fact names the files it came from; what can't be settled from the source is a
// question for the owner, never a guess.

import { relative, resolve } from "node:path";

import { detectStorage, type StorageSettings } from "../storage/index.ts";
import { type IdentityFacts, detectIdentity } from "./identity.ts";
import { type Library, inventory, roles } from "./libraries.ts";
import { type ContentFacts, detectContent, ownProject } from "./content.ts";
import { type NavigationFacts, detectNavigation } from "./navigation.ts";
import { appSources, constants } from "./ast.ts";
import { type StackFacts, detectStack } from "./stack.ts";
import { type ProjectFacts, detectProject } from "./project.ts";
import { type Fact, type PackageJson, type Question, RnTree, allDependencies } from "./tree.ts";

export type Analysis = {
  schema: "rn2native-analysis/1";
  /** The RN app's package, relative to the directory the analysis is written in. */
  rn_root: string;
  project: ProjectFacts | null;
  identity: IdentityFacts;
  navigation: NavigationFacts | null;
  /** What the content generators read: the theme, assets, the files without copy, the JSON config, i18n. */
  content: ContentFacts | null;
  libraries: Library[];
  /** Dependencies with native code that rn2native's library table doesn't know. */
  unmapped: string[];
  stack: {
    navigation: string[];
    state: string[];
    /** What the code does with them: stores, clients, endpoints, operations, sign-in, session keys. */
    code: StackFacts | null;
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
  const skip = new Set(["ios", "android", "node_modules", "assets", "__tests__", "__mocks__", "test", "tests", "e2e", "detox", "storybook", ".storybook", "scripts", "patches", "docs", "public", "web", "bin", "tools", "tooling", "fastlane", "coverage", "dist"]);
  return tree
    .list()
    .filter((name) => !name.startsWith(".") && !skip.has(name) && !ownProject(tree, name) && tree.files(name, (path) => /\.[jt]sx?$/.test(path) && !/\.(test|spec)\./.test(path), 1).length > 0);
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
    content: null,
    libraries: [],
    unmapped: [],
    stack: { navigation: [], state: [], code: null, data: [], auth: [], storage: { value: null, from: [], others: [] } },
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
  if (project?.kind.value === "expo-managed") notes.push("an Expo managed app has no ios/ or android/: the RN reference build generates them with `expo prebuild` in the RN checkout");
  const navigation = roles(libraries, "navigation");
  const dirs = sourceDirs(app);
  const files = appSources(app, dirs);
  const known = constants(files);
  const screens = detectNavigation(app, dirs, navigation, files, known);
  const graphqlFiles = dirs.flatMap((dir) => app.files(dir, (path) => /\.(graphql|gql)$/.test(path))).map((path) => ({ path, text: app.read(path) ?? "" }));
  const code = detectStack(files, known, graphqlFiles);
  const signIn = code.sign_in;
  if (signIn && !signIn.seedable)
    notes.push(`the app signs in with ${signIn.kind} (${signIn.file}:${signIn.line}), which keeps its session in native storage rn2native can't write: flows sign in through the app's own sign-in screens, not \`rn2native app sign-in\``);
  if (!signIn) notes.push("no sign-in call found (a GraphQL mutation or REST POST named like log in, or an auth SDK): write the sign-in hook by hand, or sign in through the app's screens in flows");
  const secure = code.session_keys.filter((k) => k.store === "secure");
  if (secure.length) notes.push(`session values in secure storage (${secure.map((k) => k.key).join(", ")}) can't be read or seeded: fixtures start signed out unless the app also keeps the session in its key-value store`);
  const data = roles(libraries, "data");
  if (screens.facts?.main_root) notes.push(`several root navigators: the launch screens come from the largest, ${screens.facts.main_root}. Check launch`);
  const testIds = new Set((screens.facts?.routes ?? []).map((route) => route.test_id).filter((id): id is string => Boolean(id)));
  const content = detectContent(app, dirs, files, allDependencies(pkg), testIds);
  if (!content.theme) notes.push("no theme found (an object of colors): set rn_sources.theme by hand, or the design tokens stay empty");
  if (content.i18n)
    notes.push(
      `the app's copy is in ${content.i18n.value.library} locale files (${content.i18n.value.files.length ? content.i18n.value.files.slice(0, 3).join(", ") : "none found"}): rn2native's strings come from copy written in the code, so the locale files need carrying over by hand for now`,
    );
  if (content.config?.value.injected.length)
    notes.push(`${content.config.value.file} holds secrets (${content.config.value.injected.join(", ")}): listed as injected, so only their names reach shared/config. Check the split`);

  return {
    ...base,
    identity: identity.facts,
    navigation: screens.facts,
    content,
    libraries,
    unmapped,
    stack: {
      navigation,
      state: roles(libraries, "state"),
      code,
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
