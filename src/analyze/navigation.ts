// The RN app's navigation, read from its source: its routes, which navigator holds each, which are
// behind sign-in, the screen each session launches on, and each screen's root test ID.
//
// React Navigation: navigators made with create*Navigator(), their screens as JSX (<N.Screen name
// component>, in <N.Navigator> or <N.Group>) or as the static config ({ screens, groups }). A screen
// rendered under a condition on the session (`isSignedIn ? … : …`, `token && …`, a group's `if`) is
// signed in or signed out. Expo Router: the files under app/ are the routes, and a layout's
// <Stack.Protected guard> or <Redirect> marks what's behind sign-in. Wix Navigation:
// registerComponent names the screens, setRoot the launch.
//
// It's static reading: names built at run time aren't seen. What it can't settle is a question.

import { dirname, join, normalize } from "node:path";

import { type Node, type SourceFile, SOURCE, appSources, attribute, constants, dotted, jsxName, load, parseSource, stringOf, walk } from "./ast.ts";
import { type Fact, type Question, RnTree } from "./tree.ts";

export { parseSource };


export type Session = "signed-in" | "signed-out";

export type Route = {
  name: string;
  navigator: string;
  kind: "stack" | "tabs" | "drawer" | "files" | "registered";
  component: string | null;
  file: string;
  line: number;
  session: Session | null;
  /** The navigator this screen renders, when it's a nested navigator. */
  child: string | null;
  /** The first testID the screen's component renders. */
  test_id: string | null;
  /** The file that defines the screen's component, when rn2native can follow it there. */
  screen_file?: string | null;
};

export type Launch = { screen: string; test_id: string | null };

export type NavigationFacts = {
  library: "react-navigation" | "expo-router" | "wix-navigation" | null;
  routes: Route[];
  launch: Partial<Record<Session, Fact<Launch>>>;
  /** The pattern most root test IDs follow, with the screen name as its group, e.g. ^(\w+)_Screen$. */
  screen_test_id: Fact<string> | null;
  /** Set when the root navigator was chosen among several: which, and the others. */
  main_root?: string;
};

// --- the session a condition stands for -----------------------------------------------------------

const SIGNED_IN_WORDS = /(signed|logged|sign|log)_?in(?![a-z])|is_?auth|authenticated|token|session|user(?!_?name)|current_?user|has_?account/i;
const SIGNED_OUT_WORDS = /(signed|logged|sign|log)_?out(?![a-z])|unauth|guest|anonymous|no_?user|needs_?(login|sign)/i;

/** The session a condition is true in, from the names it reads; null when it doesn't read one. */
export const conditionSession = (test: Node | undefined, code: string): Session | null => {
  if (!test) return null;
  if (test.type === "UnaryExpression" && test.operator === "!") {
    const inner = conditionSession(test.argument, code);
    return inner === "signed-in" ? "signed-out" : inner === "signed-out" ? "signed-in" : null;
  }
  if (test.type === "BinaryExpression" && ["==", "===", "!=", "!=="].includes(test.operator)) {
    // A status compared with a string naming the session: status === "signOut", authState !== "authenticated".
    const named = [test.left, test.right].find((side: Node) => side.type === "StringLiteral");
    if (named) {
      const text = named.value.replace(/([a-z])([A-Z])/g, "$1_$2");
      const session = SIGNED_OUT_WORDS.test(text) ? "signed-out" : SIGNED_IN_WORDS.test(text) ? "signed-in" : null;
      if (session) return test.operator.startsWith("=") ? session : session === "signed-in" ? "signed-out" : "signed-in";
    }
    const literal = [test.left, test.right].find((side: Node) => side.type === "NullLiteral" || (side.type === "Identifier" && side.name === "undefined") || side.type === "BooleanLiteral");
    const other = literal === test.left ? test.right : test.left;
    const session = conditionSession(other, code);
    if (!session || !literal) return session;
    const truthy = literal.type === "BooleanLiteral" ? literal.value : false;
    const equal = test.operator.startsWith("=");
    return equal === truthy ? session : session === "signed-in" ? "signed-out" : "signed-in";
  }
  const text = code.slice(test.start, test.end).replace(/([a-z])([A-Z])/g, "$1_$2");
  if (SIGNED_OUT_WORDS.test(text)) return "signed-out";
  if (SIGNED_IN_WORDS.test(text)) return "signed-in";
  return null;
};

/** The session a JSX node is rendered in: the nearest conditional on the session above it. */
const sessionAbove = (node: Node, ancestors: Node[], code: string): Session | null => {
  let child = node;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i];
    if (parent.type === "ConditionalExpression" && (parent.consequent === child || parent.alternate === child)) {
      const session = conditionSession(parent.test, code);
      if (session) return parent.consequent === child ? session : session === "signed-in" ? "signed-out" : "signed-in";
    }
    if (parent.type === "IfStatement" && (parent.consequent === child || parent.alternate === child)) {
      const session = conditionSession(parent.test, code);
      if (session) return parent.consequent === child ? session : session === "signed-in" ? "signed-out" : "signed-in";
    }
    if (parent.type === "LogicalExpression" && parent.operator === "&&" && parent.right === child) {
      const session = conditionSession(parent.left, code);
      if (session) return session;
    }
    if (parent.type === "JSXElement" && /\.Protected$/.test(jsxName(parent.openingElement?.name) ?? "")) {
      const guard = attribute(parent, "guard");
      const session = conditionSession(guard?.expression, code);
      if (session) return session;
    }
    child = parent;
  }
  return null;
};

// --- components, their files and their root test ids ---------------------------------------------

const EXTENSIONS = ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

/**
 * Import aliases: tsconfig's compilerOptions.paths ("@screens/*": ["app/screens/*"]) and babel's
 * module-resolver alias ("@screens": "./app/screens"), as prefix → folder.
 */
const aliasCache = new WeakMap<RnTree, Array<[string, string]>>();
export const importAliases = (tree: RnTree): Array<[string, string]> => {
  const cached = aliasCache.get(tree);
  if (cached) return cached;
  const out: Array<[string, string]> = [];
  const tsconfig = tree.read("tsconfig.json");
  if (tsconfig) {
    try {
      const json = JSON.parse(tsconfig.replace(/\/\*[\s\S]*?\*\/|(^|[^:"])\/\/.*$/gm, "$1").replace(/,(\s*[}\]])/g, "$1"));
      const baseUrl = json.compilerOptions?.baseUrl ?? ".";
      for (const [pattern, targets] of Object.entries<string[]>(json.compilerOptions?.paths ?? {}))
        if (targets?.[0]) out.push([pattern.replace(/\*$/, ""), normalize(join(baseUrl, targets[0].replace(/\*$/, "")))]);
    } catch {
      // A tsconfig rn2native can't read: no aliases from it.
    }
  }
  for (const name of ["babel.config.js", ".babelrc", "babel.config.cjs"]) {
    const text = tree.read(name);
    const alias = text?.match(/alias\s*:\s*\{([\s\S]*?)\}/)?.[1];
    for (const m of alias?.matchAll(/["']?([@~#$\w/-]+)["']?\s*:\s*["']\.?\/?([^"']+)["']/g) ?? []) out.push([m[1].endsWith("/") ? m[1] : `${m[1]}/`, `${m[2].replace(/\/$/, "")}/`]);
  }
  aliasCache.set(tree, out);
  return out;
};

/** The app-relative path an import source names: relative, or through an alias; null for a package. */
const importBase = (file: SourceFile, source: string, tree: RnTree): string | null => {
  if (source.startsWith(".")) return normalize(join(dirname(file.path), source));
  for (const [prefix, target] of importAliases(tree)) {
    const bare = prefix.replace(/\/$/, "");
    if (source === bare) return normalize(target.replace(/\/$/, ""));
    if (source.startsWith(prefix)) return normalize(join(target, source.slice(prefix.length)));
  }
  return null;
};

/** Where an import of `component` in `file` points, as an app-relative path. */
const importedFrom = (file: SourceFile, component: string, tree: RnTree): { path: string; name: string } | null => {
  let found: { path: string; name: string } | null = null;
  walk(file.ast, (node) => {
    if (found || node.type !== "ImportDeclaration") return;
    const base = importBase(file, String(node.source.value), tree);
    if (!base) return;
    for (const spec of node.specifiers ?? []) {
      if (spec.local?.name !== component) continue;
      const path = EXTENSIONS.map((ext) => base + ext).find((candidate) => tree.read(candidate) !== null);
      if (path) found = { path, name: spec.type === "ImportDefaultSpecifier" ? "default" : (spec.imported?.name ?? component) };
    }
  });
  return found;
};

/** The body of the component `name` (or the default export) in a file. */
const componentBody = (ast: Node, name: string): Node | null => {
  let body: Node | null = null;
  walk(ast, (node) => {
    if (body) return;
    if (name === "default" && node.type === "ExportDefaultDeclaration") body = node.declaration;
    else if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id?.name === name) body = node;
    else if (node.type === "VariableDeclarator" && node.id?.name === name) body = node.init;
  });
  return body;
};

/** Where each component is defined, by name, across the app's sources. */
type Definitions = Map<string, Array<{ body: Node; code: string; file?: SourceFile }>>;

const definitions = (files: SourceFile[]): Definitions => {
  const out: Definitions = new Map();
  for (const file of files) {
    const add = (name: string | undefined, body: Node) => {
      if (name && /^[A-Z]/.test(name)) out.set(name, [...(out.get(name) ?? []), { body, code: file.code, file }]);
    };
    walk(file.ast, (node) => {
      if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") add(node.id?.name, node);
      else if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.init && ["ArrowFunctionExpression", "FunctionExpression", "CallExpression", "ClassExpression"].includes(node.init.type))
        add(node.id.name, node.init);
    });
  }
  return out;
};

/**
 * The first testID the component renders. `component` is followed to its file through a relative
 * import; when that fails (a barrel, a path alias), it's the one component of that name in the app.
 */
const resolveComponent = (file: SourceFile, component: string | null, tree: RnTree, files: Map<string, SourceFile>, defined: Definitions): { body: Node; code: string; file?: SourceFile } | null => {
  if (!component) return null;
  const target = importedFrom(file, component, tree);
  const source = target ? (files.get(target.path) ?? load(tree, target.path)) : file;
  if (target && source) files.set(target.path, source);
  const local = source ? componentBody(source.ast, target?.name ?? component) : null;
  if (local && source) return { body: local, code: source.code, file: source };
  const elsewhere = defined.get(component.split(".").pop()!) ?? [];
  return elsewhere.length === 1 ? elsewhere[0] : null;
};

/** The file defining the route's component (the route's own file for a file-based route). */
const screenFile = (file: SourceFile, component: string | null, tree: RnTree, files: Map<string, SourceFile>, defined: Definitions = new Map()): string | null =>
  resolveComponent(file, component, tree, files, defined)?.file?.path ?? null;

const rootTestId = (file: SourceFile, component: string | null, tree: RnTree, known: Map<string, string>, files: Map<string, SourceFile>, defined: Definitions = new Map(), depth = 0): string | null => {
  const found = resolveComponent(file, component, tree, files, defined);
  if (!found || depth > 3) return null;
  const home = found.file ?? file;
  // `export default Server`: the component it names.
  if (found.body.type === "Identifier") {
    const named = rootTestId(home, found.body.name, tree, known, files, defined, depth + 1);
    if (named) return named;
  }
  // A component wrapped in higher-order components (withDatabase(enhance(Server))): the one inside.
  if (found.body.type === "CallExpression") {
    let inner: string | null = null;
    walk(found.body, (node) => {
      if (node.type === "CallExpression")
        for (const arg of node.arguments ?? []) if (arg.type === "Identifier" && /^[A-Z]/.test(arg.name)) inner = arg.name;
    });
    const wrapped = inner ? rootTestId(home, inner, tree, known, files, defined, depth + 1) : null;
    if (wrapped) return wrapped;
  }
  // The test ID on the JSX it returns first (the screen's root), then any in its body.
  const returned: Node[] = [];
  walk(found.body, (node, ancestors) => {
    if (node.type !== "JSXElement" && node.type !== "JSXFragment") return;
    const parent = ancestors.at(-1);
    if (parent?.type === "ReturnStatement" || parent?.type === "ArrowFunctionExpression" || parent?.type === "ParenthesizedExpression") returned.push(node);
  });
  let id: string | null = null;
  for (const scope of [...returned.map((node) => node.openingElement ?? node), found.body]) {
    walk(scope, (node) => {
      if (!id && node.type === "JSXAttribute" && ["testID", "nativeID"].includes(node.name?.name)) id = stringOf(node.value, known);
    });
    if (id) return id;
  }
  // No test ID of its own: the component it renders as its root (a route file around the screen).
  let root: string | null = null;
  walk(found.body, (node, ancestors) => {
    if (root || node.type !== "JSXElement") return;
    const parent = ancestors.at(-1);
    if (parent?.type !== "ReturnStatement" && parent?.type !== "ArrowFunctionExpression") return;
    const name = jsxName(node.openingElement?.name) ?? "";
    if (/^[A-Z]\w*$/.test(name)) root = name;
  });
  return root && root !== component ? rootTestId(home, root, tree, known, files, defined, depth + 1) : null;
};

const NAVIGATING = new Set(["navigate", "replace", "reset", "push", "dispatch", "resetRoot"]);

/**
 * The routes a component navigates to on its own (a splash or loading screen that sends the user
 * on), each with the session the call is made in. Calls in JSX attributes (onPress and the like)
 * wait for the user and don't count. A call made under no session condition, beside calls that
 * are, is taken as the other session's; a session with no call stays on the component's screen.
 */
export const navigatesTo = (body: Node, code: string, known: Map<string, string>, names: Set<string> = NAVIGATING): Array<{ name: string; session: Session | null }> => {
  const out: Array<{ name: string; session: Session | null }> = [];
  walk(body, (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const callee = node.callee?.type === "Identifier" ? node.callee.name : (node.callee?.property?.name ?? "");
    if (!names.has(callee)) return;
    // A call in a JSX attribute (onPress, …) waits for the user: it isn't where a session lands.
    if (ancestors.some((a) => a.type === "JSXAttribute")) return;
    let name = stringOf(node.arguments?.[0], known);
    if (!name)
      walk(node.arguments, (inner) => {
        if (!name && inner.type === "ObjectProperty" && (inner.key?.name ?? inner.key?.value) === "name") name = stringOf(inner.value, known);
      });
    if (name) out.push({ name, session: sessionAbove(node, ancestors, code) });
  });
  const sessions = new Set(out.map((target) => target.session).filter(Boolean));
  if (sessions.size === 1) {
    const other: Session = sessions.has("signed-in") ? "signed-out" : "signed-in";
    return out.map((target) => (target.session ? target : { ...target, session: other }));
  }
  return out;
};


/**
 * The navigating calls, with the app's own wrappers: a function that passes its first parameter on
 * to one (`const navigationReset = (screen) => navigationRef.dispatch(CommonActions.reset({ routes: [{ name: screen }] }))`).
 */
export const navigatingNames = (files: SourceFile[]): Set<string> => {
  const names = new Set(NAVIGATING);
  for (let round = 0; round < 2; round++)
    for (const file of files)
      walk(file.ast, (node) => {
        const fn = node.type === "FunctionDeclaration" ? node : node.type === "VariableDeclarator" && ["ArrowFunctionExpression", "FunctionExpression"].includes(node.init?.type) ? node.init : null;
        const name: string | undefined = node.id?.name;
        const param = fn?.params?.[0];
        if (!fn || !name || names.has(name) || param?.type !== "Identifier") return;
        let forwards = false;
        walk(fn.body, (inner) => {
          if (forwards || (inner.type !== "CallExpression" && inner.type !== "OptionalCallExpression")) return;
          const callee = inner.callee?.type === "Identifier" ? inner.callee.name : (inner.callee?.property?.name ?? "");
          if (!NAVIGATING.has(callee) && !names.has(callee)) return;
          // As the route's name: the first argument, or a `name:` (reset({ routes: [{ name: screen }] })).
          const first = inner.arguments?.[0];
          if (first?.type === "Identifier" && first.name === param.name) forwards = true;
          walk(inner.arguments, (arg) => {
            if (arg.type === "ObjectProperty" && (arg.key?.name ?? arg.key?.value) === "name" && arg.value?.type === "Identifier" && arg.value.name === param.name) forwards = true;
          });
        });
        if (forwards) names.add(name);
      });
  return names;
};

const CONDITIONS = new Set(["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchCase"]);

/**
 * Where the app sends each session from a launch screen that shows nothing itself: one function,
 * anywhere in the app (an auth provider, an effect), that navigates under a sign-in condition and,
 * failing every condition, somewhere else (`if (isAuthenticated) return reset(Unlock); … reset(Intro)`).
 * Only the root navigator's routes count, and only outside the screens' own files: a screen
 * navigates after the user acts, the launch is decided before any screen is chosen. Null unless
 * exactly one answer is found.
 */
export const appRedirect = (files: SourceFile[], names: Set<string>, known: Map<string, string>, rootRoutes: Set<string>, screenFiles: Set<string> = new Set()): { "signed-in": string; "signed-out": string; from: string } | null => {
  const found: Array<{ "signed-in": string; "signed-out": string; from: string }> = [];
  for (const file of files) {
    if (/\.web\.[jt]sx?$/.test(file.path) || screenFiles.has(file.path)) continue;
    walk(file.ast, (node) => {
      const fn = ["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression"].includes(node.type) ? node : null;
      if (!fn || fn.body?.type !== "BlockStatement") return;
      const calls: Array<{ name: string; session: Session | null; conditions: number; line: number }> = [];
      walk(fn.body, (inner, ancestors) => {
        if (inner.type !== "CallExpression" && inner.type !== "OptionalCallExpression") return;
        const callee = inner.callee?.type === "Identifier" ? inner.callee.name : (inner.callee?.property?.name ?? "");
        if (!names.has(callee) || ancestors.some((a) => a.type === "JSXAttribute")) return;
        const name = stringOf(inner.arguments?.[0], known);
        if (!name || !rootRoutes.has(name)) return;
        calls.push({ name, session: sessionAbove(inner, ancestors, file.code), conditions: ancestors.filter((a) => CONDITIONS.has(a.type)).length, line: inner.loc?.start.line ?? 0 });
      });
      const signedIn = calls.find((c) => c.session === "signed-in" && c.conditions === 1);
      const fallback = calls.filter((c) => c.conditions === 0 && c.session !== "signed-in").at(-1);
      if (signedIn && fallback && signedIn.name !== fallback.name) found.push({ "signed-in": signedIn.name, "signed-out": fallback.name, from: `${file.path}:${signedIn.line}` });
    });
  }
  const distinct = new Set(found.map((f) => `${f["signed-in"]}>${f["signed-out"]}`));
  return distinct.size === 1 ? found[0] : null;
};

// --- React Navigation --------------------------------------------------------------------------

const KIND: Array<[RegExp, Route["kind"]]> = [
  [/Tab/, "tabs"],
  [/Drawer/, "drawer"],
  [/Stack/, "stack"],
];
const navigatorKind = (creator: string): Route["kind"] => KIND.find(([pattern]) => pattern.test(creator))?.[1] ?? "stack";

/** `owner`: the component that renders the navigator (`function TabsNavigator() { return <Tab.Navigator> }`). */
type Navigator = { id: string; kind: Route["kind"]; file: string; initial: string | null; routes: Route[]; owner?: string; firsts?: Record<string, string> };

const reactNavigation = (files: SourceFile[], tree: RnTree, known: Map<string, string>, defined: Definitions): Navigator[] => {
  const navigators: Navigator[] = [];
  const cache = new Map(files.map((file) => [file.path, file]));
  // Which component renders which navigator, to nest them.
  const renders = new Map<string, Navigator>();
  // One navigator object rendered by several components (`const Stack = createStackNavigator()`,
  // then <Stack.Navigator> in OnboardingStack, ProfileStack, …) is a navigator per component:
  // each <X.Navigator> element's own, by the element.
  const byElement = new Map<Node, Navigator>();
  const split = new Set<Navigator>();

  for (const file of files) {
    const local = new Map<string, Navigator>();
    walk(file.ast, (node, ancestors) => {
      if (node.type !== "VariableDeclarator" || node.init?.type !== "CallExpression") return;
      const creator = dotted(node.init.callee) ?? "";
      // create*Navigator, and wrappers around one (createNativeStackNavigatorWithAuth).
      if (!/^create\w*Navigator\w*$/.test(creator.split(".").pop() ?? "")) return;
      const id = node.id?.name ?? `${file.path}:${node.loc?.start.line}`;
      const navigator: Navigator = { id, kind: navigatorKind(creator), file: file.path, initial: null, routes: [] };
      local.set(id, navigator);
      navigators.push(navigator);
      // The static API: create*Navigator({ initialRouteName, screens, groups }).
      const config = node.init.arguments?.[0];
      if (config?.type === "ObjectExpression") {
        const prop = (object: Node, key: string) => object.properties?.find((p: Node) => (p.key?.name ?? p.key?.value) === key)?.value;
        navigator.initial = stringOf(prop(config, "initialRouteName"), known);
        const addScreens = (screens: Node | undefined, session: Session | null) => {
          for (const p of screens?.properties ?? []) {
            const name = p.key?.name ?? p.key?.value;
            if (!name) continue;
            const value = p.value?.type === "ObjectExpression" ? prop(p.value, "screen") : p.value;
            const condition = p.value?.type === "ObjectExpression" ? prop(p.value, "if") : undefined;
            const component = dotted(value);
            navigator.routes.push({
              name, navigator: id, kind: navigator.kind, component, file: file.path, line: p.loc?.start.line ?? 0,
              session: conditionSession(condition, file.code) ?? session, child: null, test_id: rootTestId(file, component, tree, known, cache, defined), screen_file: screenFile(file, component, tree, cache, defined),
            });
          }
        };
        addScreens(prop(config, "screens"), null);
        for (const group of prop(config, "groups")?.properties ?? []) addScreens(prop(group.value, "screens"), conditionSession(prop(group.value, "if"), file.code));
      }
      void ancestors;
    });

    walk(file.ast, (node, ancestors) => {
      if (node.type !== "JSXElement") return;
      const name = jsxName(node.openingElement?.name) ?? "";
      const [object, member] = name.split(".");
      const navigator = local.get(object) ?? navigators.find((n) => n.id === object);
      if (!navigator) return;
      if (member === "Navigator") {
        const owner = [...ancestors].reverse().find((a) => ["FunctionDeclaration", "VariableDeclarator", "ClassDeclaration"].includes(a.type));
        const ownerName: string | undefined = owner?.id?.name;
        let instance = navigator;
        if (ownerName && navigator.owner && navigator.owner !== ownerName) {
          instance = renders.get(ownerName) ?? { id: ownerName, kind: navigator.kind, file: file.path, initial: null, routes: [], owner: ownerName };
          if (!navigators.includes(instance)) navigators.push(instance);
          split.add(navigator);
        }
        instance.initial ??= stringOf(attribute(node, "initialRouteName"), known);
        if (ownerName) {
          renders.set(ownerName, instance);
          instance.owner = ownerName;
        }
        byElement.set(node, instance);
      }
      if (member === "Screen") {
        const element = [...ancestors].reverse().find((a) => a.type === "JSXElement" && byElement.has(a));
        const navigator = (element && byElement.get(element)) ?? local.get(object) ?? navigators.find((n) => n.id === object)!;
        const routeName = stringOf(attribute(node, "name"), known);
        if (!routeName) return;
        // component={X}, or getComponent={() => X} (loaded on first use).
        const componentAttr = attribute(node, "component");
        const getComponent = attribute(node, "getComponent");
        const lazy = getComponent?.type === "JSXExpressionContainer" && getComponent.expression?.type === "ArrowFunctionExpression" ? getComponent.expression.body : null;
        const component = componentAttr?.type === "JSXExpressionContainer" ? dotted(componentAttr.expression) : lazy ? dotted(lazy) : null;
        navigator.routes.push({
          name: routeName, navigator: navigator.id, kind: navigator.kind, component, file: file.path, line: node.loc?.start.line ?? 0,
          session: sessionAbove(node, ancestors, file.code), child: null, test_id: rootTestId(file, component, tree, known, cache, defined), screen_file: screenFile(file, component, tree, cache, defined),
        });
      }
    });
  }
  // Navigators of the same name in different files (two `const Stack`s): each takes the name of the
  // component rendering it, so nesting and the root are told apart.
  const kept = navigators.filter((n) => n.routes.length > 0);
  const named = (id: string) => kept.filter((n) => n.id === id).length;
  for (const navigator of kept)
    if ((named(navigator.id) > 1 || split.has(navigator)) && navigator.owner && !kept.some((n) => n.id === navigator.owner)) {
      navigator.id = navigator.owner;
      for (const route of navigator.routes) route.navigator = navigator.id;
    }
  for (const navigator of kept)
    for (const route of navigator.routes) {
      // component={Stacks.OnboardingStack}: a namespace import, matched by its last name too.
      const last = route.component?.split(".").pop();
      const rendered = route.component ? (renders.get(route.component) ?? (last ? renders.get(last) : undefined)) : undefined;
      const child = rendered?.id ?? (route.component ? kept.find((n) => n.id === route.component)?.id : undefined);
      if (child && child !== navigator.id) route.child = child;
    }
  return kept;
};

// --- Expo Router ---------------------------------------------------------------------------------

/**
 * Expo Router's routes folder: the one the entry mounts (`<ExpoRoot context={require.context("./app/routes")} />`),
 * else app/ or src/app/ with a _layout or index of its own (an app/ of plain source isn't routes).
 */
export const expoRoutesDir = (tree: RnTree): string | undefined => {
  const main = tree.json<{ main?: string }>("package.json")?.main;
  for (const entry of [main, "index.tsx", "index.ts", "index.js", "index.jsx", "App.tsx", "App.js"].filter((e): e is string => Boolean(e))) {
    const code = tree.read(entry);
    const context = code && /ExpoRoot/.test(code) ? code.match(/require\.context\(\s*["'`]\.?\/?([^"'`]+?)\/?["'`]/)?.[1] : undefined;
    if (context) return join(dirname(entry), context);
  }
  // The expo-router plugin's root option in the app config: ["expo-router", { root: "./sources/app" }].
  for (const config of ["app.json", "app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"]) {
    const root = tree.read(config)?.match(/["']expo-router["']\s*,\s*\{[^}]*?\broot["']?\s*:\s*["'`]\.?\/?([^"'`]+?)\/?["'`]/)?.[1];
    if (root && tree.list(root).length) return root;
  }
  return ["app", "src/app"].find((candidate) => tree.list(candidate).some((name) => /^(_layout|index)\.[jt]sx?$/.test(name)));
};

const expoRouter = (tree: RnTree, known: Map<string, string>): Navigator[] => {
  const dir = expoRoutesDir(tree);
  if (!dir) return [];
  const files = tree.files(dir, (path) => SOURCE.test(path));
  const routeName = (path: string) => path.slice(dir.length + 1).replace(SOURCE, "");
  const protectedGroups = new Map<string, Session>();
  const redirects = new Map<string, Session>();
  const targets = new Map<string, Session>();
  // Each layout's first screen: what its group opens on when it has no index.
  const firsts: Record<string, string> = {};
  for (const path of files.filter((p) => /(^|\/)_layout\.[jt]sx?$/.test(p))) {
    const file = load(tree, path);
    if (!file) continue;
    const base = dirname(routeName(path)) === "." ? "" : `${dirname(routeName(path))}/`;
    walk(file.ast, (node, ancestors) => {
      if (node.type === "JSXElement" && /\.Screen$/.test(jsxName(node.openingElement?.name) ?? "")) {
        const name = stringOf(attribute(node, "name"), known);
        if (name && !(base in firsts)) firsts[base] = `${base}${name}`;
        const session = sessionAbove(node, ancestors, file.code);
        if (name && session) protectedGroups.set(`${base}${name}`, session);
      }
      // A layout that redirects away under a session condition serves the other session.
      if (node.type === "JSXElement" && jsxName(node.openingElement?.name) === "Redirect") {
        const session = sessionAbove(node, ancestors, file.code);
        if (session) {
          redirects.set(base.replace(/\/$/, ""), session === "signed-in" ? "signed-out" : "signed-in");
          // Where it sends that session: the screen the session lands on (href="/login").
          const href = stringOf(attribute(node, "href"), known);
          if (href) targets.set(href.replace(/^\/+|\/+$/g, "") || "index", session);
        }
      }
    });
  }
  const sessionOf = (name: string): Session | null => {
    // A redirect's target, by its URL: route groups don't show in URLs.
    const url = name.replace(/\([^)]*\)\/?/g, "").replace(/\/index$/, "") || "index";
    if (targets.has(url)) return targets.get(url)!;
    const parts = name.split("/");
    for (let i = parts.length; i > 0; i--) {
      const prefix = parts.slice(0, i).join("/");
      const found = protectedGroups.get(prefix) ?? redirects.get(prefix);
      if (found) return found;
    }
    if (redirects.has("")) return redirects.get("")!;
    // A route group named for a session: (authenticated), (auth), (unauthenticated), (guest).
    for (const part of parts) {
      const group = part.match(/^\((.+)\)$/)?.[1]?.replace(/([a-z])([A-Z])/g, "$1_$2");
      if (!group) continue;
      if (SIGNED_OUT_WORDS.test(group) || /^(auth|onboarding|login|sign_?in)$/i.test(group)) return "signed-out";
      if (SIGNED_IN_WORDS.test(group) || /^(app|main|tabs|home|protected|private)$/i.test(group)) return "signed-in";
    }
    return null;
  };
  const cache = new Map<string, SourceFile>();
  const routes: Route[] = files
    .filter((path) => !/(^|\/)(_layout|\+[a-z-]+)\.[jt]sx?$/.test(path) && !/(^|\/)_/.test(routeName(path)) && !/\.(test|spec)\./.test(path))
    .map((path) => {
      const file = load(tree, path);
      if (file) cache.set(path, file);
      return {
        name: routeName(path), navigator: dir, kind: "files" as const, component: "default", file: path, line: 1,
        session: sessionOf(routeName(path)), child: null, test_id: file ? rootTestId(file, "default", tree, known, cache) : null, screen_file: file?.path ?? null,
      };
    });
  return [{ id: dir, kind: "files", file: dir, initial: null, routes, firsts }];
};

/** The route "/" opens for Expo Router: index at the top, or inside a (group). */
const expoIndex = (routes: Route[], session: Session | null): Route | undefined =>
  routes.find((r) => r.name.replace(/\([^)]*\)\//g, "") === "index" && (session === null || r.session === session || r.session === null));

// --- Wix react-native-navigation ---------------------------------------------------------------------

const wixNavigation = (files: SourceFile[], tree: RnTree, known: Map<string, string>, defined: Definitions): { navigators: Navigator[]; roots: string[] } => {
  const routes: Route[] = [];
  const roots: string[] = [];
  const cache = new Map(files.map((file) => [file.path, file]));
  for (const file of files)
    walk(file.ast, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = dotted(node.callee) ?? "";
      if (callee.endsWith(".registerComponent")) {
        const name = stringOf(node.arguments[0], known);
        const fn = node.arguments[1];
        const component = fn?.type === "ArrowFunctionExpression" ? dotted(fn.body) : null;
        if (name) routes.push({ name, navigator: "registered", kind: "registered", component, file: file.path, line: node.loc?.start.line ?? 0, session: null, child: null, test_id: rootTestId(file, component, tree, known, cache, defined), screen_file: screenFile(file, component, tree, cache, defined) });
      }
      if (callee.endsWith(".setRoot"))
        walk(node.arguments, (inner) => {
          if (inner.type === "ObjectProperty" && (inner.key?.name ?? inner.key?.value) === "name") {
            const name = stringOf(inner.value, known);
            if (name && !roots.includes(name)) roots.push(name);
          }
        });
    });
  return { navigators: routes.length ? [{ id: "registered", kind: "registered", file: "", initial: roots[0] ?? null, routes }] : [], roots };
};

// --- the launch -------------------------------------------------------------------------------------

/** The screen a navigator opens on for a session: its initial route (or first), followed into nested navigators. */
const openingScreen = (navigators: Navigator[], navigator: Navigator, session: Session | null, depth = 0): Route | undefined => {
  if (depth > 8) return undefined;
  const eligible = navigator.routes.filter((r) => session === null || r.session === null || r.session === session);
  const preferSession = session ? eligible.filter((r) => r.session === session) : [];
  const pool = preferSession.length ? preferSession : eligible;
  const route = pool.find((r) => r.name === navigator.initial) ?? pool[0];
  const child = route?.child ? navigators.find((n) => n.id === route.child) : undefined;
  return child ? (openingScreen(navigators, child, session, depth + 1) ?? route) : route;
};

/** The suffix or prefix most root test IDs share around the screen name, as a pattern; null when none does. */
export const screenTestIdPattern = (routes: Route[]): string | null => {
  const pairs = routes.filter((r) => r.test_id).map((r) => ({ id: r.test_id!, raw: r.name.split("/").pop()!.replace(/^\(|\)$/g, "") }));
  if (pairs.length < 2) return null;
  const counts = new Map<string, number>();
  let underscores = false;
  for (const { id, raw } of pairs) {
    // The name as the route has it (channel_list), or without separators (ChannelList).
    const name = [raw, raw.replace(/[^A-Za-z0-9]/g, "")].find((n) => n && id.toLowerCase().includes(n.toLowerCase()));
    if (!name) continue;
    const at = id.toLowerCase().indexOf(name.toLowerCase());
    if (name.includes("_")) underscores = true;
    const key = `${id.slice(0, at)}\u0000${id.slice(at + name.length)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [best, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!best || count! * 2 < pairs.length || best === "\u0000") return null;
  const [before, after] = best.split("\u0000");
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `^${escape(before)}([A-Za-z0-9${underscores ? "_" : ""}]+)${escape(after)}$`;
};

export const detectNavigation = (
  tree: RnTree,
  sourceDirs: string[],
  libraries: string[],
  files: SourceFile[] = appSources(tree, sourceDirs),
  known: Map<string, string> = constants(files),
): { facts: NavigationFacts; questions: Question[] } => {
  const defined = definitions(files);
  const questions: Question[] = [];

  let library: NavigationFacts["library"] = null;
  let navigators: Navigator[] = [];
  let wixRoots: string[] = [];
  if (libraries.includes("expo-router")) {
    library = "expo-router";
    navigators = expoRouter(tree, known);
  } else if (libraries.includes("wix-navigation")) {
    library = "wix-navigation";
    const wix = wixNavigation(files, tree, known, definitions(files));
    navigators = wix.navigators;
    wixRoots = wix.roots;
  } else if (libraries.includes("react-navigation")) {
    library = "react-navigation";
    navigators = reactNavigation(files, tree, known, defined);
  }
  const routes = navigators.flatMap((n) => n.routes);

  // The root navigator: the one no screen nests.
  const nested = new Set(routes.map((r) => r.child).filter(Boolean));
  let roots = navigators.filter((n) => !nested.has(n.id));
  // Several roots: leave out those only the web app renders (<FlatNavigator /> in shell.web.tsx), then
  // take one holding more screens than the others together; the rest (an account-suspended stack)
  // are special cases. That choice is noted, to be checked.
  let mainRoot: string | null = null;
  if (roots.length > 1) {
    const usedIn = (name: string) => files.filter((f) => new RegExp(`<${name}[\\s/>]`).test(f.code)).map((f) => f.path);
    const native = roots.filter((n) => {
      const uses = n.owner ? usedIn(n.owner) : [];
      return !uses.length || uses.some((path) => !/\.web\.[jt]sx?$/.test(path));
    });
    if (native.length) roots = native;
  }
  // Several roots, each the app's whole UI for one session: `if (authenticated) return <AuthScreens />;
  // return <PublicScreens />`. A root rendered beside another that is under a session condition is
  // the other session's.
  const sessionRoots: Partial<Record<Session, Navigator>> = {};
  if (roots.length > 1) {
    for (const file of files) {
      if (/\.web\.[jt]sx?$/.test(file.path)) continue;
      const here: Array<{ root: Navigator; session: Session | null }> = [];
      walk(file.ast, (node, ancestors) => {
        if (node.type !== "JSXElement") return;
        const name = jsxName(node.openingElement?.name);
        const root = roots.find((r) => r.owner && r.owner === name);
        if (root) here.push({ root, session: sessionAbove(node, ancestors, file.code) });
      });
      const decided = here.filter((h) => h.session);
      if (!decided.length || new Set(here.map((h) => h.root)).size < 2) continue;
      for (const { root, session } of here) {
        const own = session ?? (decided.every((d) => d.session === decided[0].session) && decided[0].root !== root ? (decided[0].session === "signed-in" ? "signed-out" : "signed-in") : null);
        if (own && !sessionRoots[own]) sessionRoots[own] = root;
      }
      if (sessionRoots["signed-in"] && sessionRoots["signed-out"]) break;
    }
  }
  const bySession = Boolean(sessionRoots["signed-in"] && sessionRoots["signed-out"]);
  if (bySession) roots = [sessionRoots["signed-in"]!, sessionRoots["signed-out"]!];
  if (roots.length > 1 && !bySession) {
    const size = (n: Navigator, seen = new Set<string>()): number => {
      if (seen.has(n.id)) return 0;
      seen.add(n.id);
      return n.routes.reduce((sum, r) => {
        const child = r.child ? navigators.find((m) => m.id === r.child) : undefined;
        return sum + 1 + (child ? size(child, seen) : 0);
      }, 0);
    };
    const sized = roots.map((n) => [n, size(n)] as const).sort((a, b) => b[1] - a[1]);
    const rest = sized.slice(1).reduce((sum, [, s]) => sum + s, 0);
    if (sized[0][1] > rest) {
      mainRoot = `${sized[0][0].id} in ${sized[0][0].file} (${sized[0][1]} screens; also ${sized.slice(1).map(([n, s]) => `${n.id} in ${n.file}, ${s}`).join("; ")})`;
      roots = [sized[0][0]];
    }
  }
  const launch: NavigationFacts["launch"] = {};
  const hasSessions = routes.some((r) => r.session !== null);
  for (const session of ["signed-in", "signed-out"] as const) {
    let route: Route | undefined;
    if (library === "expo-router") {
      // The session's own routes first: its index, else the first screen its group's layout lists.
      const own = routes.filter((r) => r.session === session);
      const firsts = Object.values(navigators[0]?.firsts ?? {});
      route = own.length
        ? (own.find((r) => r.name.replace(/\([^)]*\)\//g, "") === "index") ?? own.find((r) => firsts.includes(r.name)) ?? own[0])
        : expoIndex(routes, session);
    }
    else if (library === "wix-navigation") route = routes.find((r) => r.name === (session === "signed-out" ? wixRoots[0] : (wixRoots[1] ?? wixRoots[0])));
    else if (bySession) route = openingScreen(navigators, sessionRoots[session]!, null);
    else if (roots.length === 1) route = openingScreen(navigators, roots[0], hasSessions ? session : null);
    if (route) launch[session] = { value: { screen: route.name, test_id: route.test_id }, from: [`${route.file}:${route.line}`] };
  }
  const names = navigatingNames(files);
  let suggested: Record<Session, Launch> | null = null;
  let redirectFrom = "";
  // No screen rendered on a session condition: the launch screen may send each session on itself.
  if (!hasSessions && !bySession && launch["signed-in"]) {
    const start = routes.find((r) => r.name === launch["signed-in"]!.value.screen);
    const file = start ? files.find((f) => f.path === start.file) : undefined;
    const found = start && file ? resolveComponent(file, start.component, tree, new Map(files.map((f) => [f.path, f])), defined) : null;
    const targets = found ? navigatesTo(found.body, found.code, known, names) : [];
    for (const session of ["signed-in", "signed-out"] as const) {
      const target = targets.find((t) => t.session === session);
      const route = target ? (routes.find((r) => r.name === target.name && r.navigator === start!.navigator) ?? routes.find((r) => r.name === target.name)) : undefined;
      const child = route?.child ? navigators.find((n) => n.id === route.child) : undefined;
      const lands = child ? (openingScreen(navigators, child, null) ?? route) : route;
      if (lands) launch[session] = { value: { screen: lands.name, test_id: lands.test_id }, from: [`${start!.file}:${start!.line}`, `${lands.file}:${lands.line}`] };
    }
    // A launch screen that sends no one on, while the app does from elsewhere (an auth provider
    // resets the navigator once the session is read): a suggestion, for the operator to confirm.
    if (!targets.length && start && library === "react-navigation") {
      const rootRoutes = new Set(routes.filter((r) => r.navigator === start.navigator).map((r) => r.name));
      const screenFiles = new Set(routes.map((r) => r.screen_file).filter((f): f is string => Boolean(f)));
      const redirect = appRedirect(files, names, known, rootRoutes, screenFiles);
      if (redirect) {
        const landing = (name: string): Launch => {
          const route = routes.find((r) => r.name === name && r.navigator === start.navigator)!;
          const child = route.child ? navigators.find((n) => n.id === route.child) : undefined;
          const lands = (child && openingScreen(navigators, child, null)) || route;
          return { screen: lands.name, test_id: lands.test_id };
        };
        suggested = { "signed-in": landing(redirect["signed-in"]), "signed-out": landing(redirect["signed-out"]) };
        redirectFrom = redirect.from;
      }
    }
  }
  // No route is signed out, but a component is shown instead of the navigator when signed out
  // (`if (!hasSession) return <LoggedOut />`, `{user ? <Tabs /> : <SignIn />}`): that's where signed-out users land.
  if ((library === "react-navigation" || library === "expo-router") && !bySession && !(launch["signed-out"] && launch["signed-out"].value.screen !== launch["signed-in"]?.value.screen) && !routes.some((r) => r.session === "signed-out")) {
    const owners = new Set(navigators.map((n) => n.owner).filter(Boolean));
    let gate: { name: string; file: SourceFile; line: number } | null = null;
    // Only where the app chooses between the whole navigator and something else, most specific
    // first: a navigator creator of its own (createStackNavigatorWithAuth), the file rendering the
    // root navigator's component, the file rendering the navigation container.
    const rootOwner = roots.length === 1 ? roots[0].owner : undefined;
    // Last, the launch screen's own file: an index route that renders `<NotAuthenticated />` when signed out.
    const launchFile = launch["signed-in"] ? routes.find((r) => r.name === launch["signed-in"]!.value.screen)?.file : undefined;
    const rank = (file: SourceFile) =>
      /function create\w*Navigator\w*\b|const create\w*Navigator\w*\s*=/.test(file.code) ? 0 : rootOwner && new RegExp(`<${rootOwner}[\\s/>]`).test(file.code) ? 1 : /<NavigationContainer\b/.test(file.code) ? 2 : file.path === launchFile ? 3 : -1;
    const deciding = files.filter((file) => !/\.web\.[jt]sx?$/.test(file.path) && rank(file) >= 0).sort((a, b) => rank(a) - rank(b));
    for (const file of deciding) {
      if (gate) continue;
      walk(file.ast, (node, ancestors) => {
        if (gate || node.type !== "JSXElement") return;
        const name = jsxName(node.openingElement?.name) ?? "";
        if (!/^[A-Z]\w*$/.test(name) || /(Provider|Navigator|Container|Redirect|Fragment|Boundary|View|Text)$/.test(name) || owners.has(name)) return;
        const parent = ancestors.at(-1);
        const shown = parent?.type === "ReturnStatement" || parent?.type === "ConditionalExpression" || (parent?.type === "LogicalExpression" && parent.right === node);
        if (shown && sessionAbove(node, ancestors, file.code) === "signed-out") gate = { name, file, line: node.loc?.start.line ?? 0 };
      });
    }
    if (gate) {
      const { name, file, line } = gate as { name: string; file: SourceFile; line: number };
      const testId = rootTestId(file, name, tree, known, new Map(files.map((f) => [f.path, f])), defined);
      launch["signed-out"] = { value: { screen: name, test_id: testId }, from: [`${file.path}:${line}`] };
      // The signed-in screen's test ID read from the gate it shows when signed out isn't the signed-in one.
      if (testId && launch["signed-in"]?.value.test_id === testId) launch["signed-in"] = { ...launch["signed-in"], value: { ...launch["signed-in"].value, test_id: null } };
    }
  }
  // The suggestion replaces the empty launch screen: config gets no launch until it's confirmed.
  const launchScreen = launch["signed-in"]?.value.screen;
  if (suggested) {
    delete launch["signed-in"];
    delete launch["signed-out"];
    const compact = Object.fromEntries(Object.entries(suggested).map(([session, l]) => [session, { screen: l.screen, ...(l.test_id ? { test_id: l.test_id } : {}) }]));
    questions.push({
      id: "launch-redirect",
      key: "launch",
      message: `the launch screen, ${launchScreen}, shows nothing and sends no one on; ${redirectFrom} sends signed-in users to ${suggested["signed-in"].screen} and everyone else to ${suggested["signed-out"].screen}: confirm, or set launch`,
      suggested: JSON.stringify(compact),
    });
    for (const session of ["signed-in", "signed-out"] as const)
      if (!suggested[session].test_id)
        questions.push({ id: `launch-test-id-${session}`, key: `launch.${session}.test_id`, message: `the ${session} launch screen, ${suggested[session].screen}, renders no testID rn2native can read: which test ID shows it has loaded?` });
  }
  const settled = Boolean(suggested) || (Boolean(launch["signed-in"] && launch["signed-out"]) && launch["signed-in"]?.value.screen !== launch["signed-out"]?.value.screen);
  const pattern = screenTestIdPattern(routes);

  if (!library) questions.push({ id: "navigation", key: "launch", message: "no navigation library rn2native reads (React Navigation, Expo Router, Wix Navigation): set launch.signed-in and launch.signed-out" });
  else if (!routes.length) questions.push({ id: "routes", key: "launch", message: `${library} is a dependency, but no routes were found in the source: set launch.signed-in and launch.signed-out` });
  else if (roots.length > 1 && !bySession && library === "react-navigation")
    questions.push({ id: "root-navigator", key: "launch", message: `several navigators aren't nested in another (${roots.map((r) => `${r.id} in ${r.file}`).join(", ")}): set launch.signed-in and launch.signed-out` });
  if (library && routes.length && !hasSessions && !settled && !bySession && library !== "wix-navigation")
    questions.push({ id: "auth-gate", key: "launch.signed-out", message: `no screens are rendered on a sign-in condition, so signed-in and signed-out launch on ${launch["signed-in"]?.value.screen ?? "the same screen"}: confirm, or set launch.signed-out` });
  for (const session of ["signed-in", "signed-out"] as const)
    if (launch[session] && !launch[session]!.value.test_id)
      questions.push({ id: `launch-test-id-${session}`, key: `launch.${session}.test_id`, message: `the ${session} launch screen, ${launch[session]!.value.screen}, renders no testID rn2native can read: which test ID shows it has loaded?` });

  return { facts: { library, routes, launch, screen_test_id: pattern ? { value: pattern, from: routes.filter((r) => r.test_id).map((r) => r.file).slice(0, 5) } : null, ...(mainRoot ? { main_root: mainRoot } : {}) }, questions };
};
