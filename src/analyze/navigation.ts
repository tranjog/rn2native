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

import { parse } from "@babel/parser";
import { dirname, join, normalize } from "node:path";

import { type Fact, type Question, RnTree } from "./tree.ts";

type Node = Record<string, any> & { type: string };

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
};

export type Launch = { screen: string; test_id: string | null };

export type NavigationFacts = {
  library: "react-navigation" | "expo-router" | "wix-navigation" | null;
  routes: Route[];
  launch: Partial<Record<Session, Fact<Launch>>>;
  /** The pattern most root test IDs follow, with the screen name as its group, e.g. ^(\w+)_Screen$. */
  screen_test_id: Fact<string> | null;
};

// --- parsing ------------------------------------------------------------------------------------

const SOURCE = /\.(?:[jt]sx?)$/;

export const parseSource = (code: string, path: string): Node | null => {
  try {
    return parse(code, {
      sourceType: "module",
      errorRecovery: true,
      plugins: [/\.tsx?$/.test(path) ? "typescript" : "flow", "jsx", "decorators-legacy", "classProperties"],
    }) as unknown as Node;
  } catch {
    return null;
  }
};

/** Every node under `node`, with its ancestors (nearest last). */
const walk = (node: unknown, visit: (node: Node, ancestors: Node[]) => void, ancestors: Node[] = []): void => {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, ancestors);
    return;
  }
  if (!node || typeof node !== "object" || typeof (node as Node).type !== "string") return;
  const current = node as Node;
  visit(current, ancestors);
  const next = [...ancestors, current];
  for (const [key, value] of Object.entries(current)) {
    if (key === "loc" || key === "start" || key === "end" || key === "leadingComments" || key === "trailingComments" || key === "extra") continue;
    if (value && typeof value === "object") walk(value, visit, next);
  }
};

type SourceFile = { path: string; code: string; ast: Node };

/** An expression without the wrappers that don't change its value: `as const`, `satisfies`, Object.freeze(…). */
const unwrap = (node: Node | undefined): Node | undefined => {
  if (!node) return node;
  if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) return unwrap(node.expression);
  if (node.type === "CallExpression" && dotted(node.callee) === "Object.freeze") return unwrap(node.arguments[0]);
  return node;
};

/**
 * String constants: `const A = "x"`, `const R = { A: "x", B: { C: "y" } }` (frozen or `as const`
 * too), `enum R { A = "x" }`, by name (`A`, `R.A`, `R.B.C`).
 */
const constants = (files: SourceFile[]): Map<string, string> => {
  const out = new Map<string, string>();
  const object = (prefix: string, node: Node | undefined, depth = 0) => {
    const value = unwrap(node);
    if (value?.type === "StringLiteral") out.set(prefix, value.value);
    else if (value?.type === "TemplateLiteral" && value.expressions.length === 0) out.set(prefix, value.quasis[0]?.value.cooked ?? "");
    else if (value?.type === "ObjectExpression" && depth < 4)
      for (const prop of value.properties ?? []) {
        const key = prop.key?.name ?? prop.key?.value;
        if (prop.type === "ObjectProperty" && key !== undefined && !prop.computed) object(`${prefix}.${key}`, prop.value, depth + 1);
      }
  };
  for (const file of files)
    walk(file.ast, (node) => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") object(node.id.name, node.init);
      if (node.type === "TSEnumDeclaration")
        for (const member of node.members ?? []) {
          const key = member.id?.name ?? member.id?.value;
          if (key && member.initializer?.type === "StringLiteral") out.set(`${node.id.name}.${key}`, member.initializer.value);
        }
    });
  return out;
};

/** An expression's dotted name: `Routes.Home` → "Routes.Home". */
const dotted = (node: Node | undefined): string | null => {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !node.computed) {
    const object = dotted(node.object);
    return object && node.property?.type === "Identifier" ? `${object}.${node.property.name}` : null;
  }
  return null;
};

/** A string an expression stands for: a literal, a plain template, or a known constant. */
const stringOf = (node: Node | undefined, known: Map<string, string>): string | null => {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? null;
  if (node.type === "JSXExpressionContainer") return stringOf(node.expression, known);
  if (node.type === "TSAsExpression") return stringOf(node.expression, known);
  const name = dotted(node);
  return name ? (known.get(name) ?? null) : null;
};

const jsxName = (node: Node | undefined): string | null => {
  if (!node) return null;
  if (node.type === "JSXIdentifier") return node.name;
  if (node.type === "JSXMemberExpression") {
    const object = jsxName(node.object);
    return object ? `${object}.${node.property.name}` : null;
  }
  return null;
};

const attribute = (element: Node, name: string): Node | undefined =>
  element.openingElement?.attributes?.find((a: Node) => a.type === "JSXAttribute" && a.name?.name === name)?.value;

// --- the session a condition stands for -----------------------------------------------------------

const SIGNED_IN_WORDS = /(signed|logged)_?in|is_?auth|authenticated|token|session|user(?!_?name)|current_?user|has_?account/i;
const SIGNED_OUT_WORDS = /(signed|logged)_?out|unauth|guest|anonymous|no_?user|needs_?(login|sign)/i;

/** The session a condition is true in, from the names it reads; null when it doesn't read one. */
export const conditionSession = (test: Node | undefined, code: string): Session | null => {
  if (!test) return null;
  if (test.type === "UnaryExpression" && test.operator === "!") {
    const inner = conditionSession(test.argument, code);
    return inner === "signed-in" ? "signed-out" : inner === "signed-out" ? "signed-in" : null;
  }
  if (test.type === "BinaryExpression" && ["==", "===", "!=", "!=="].includes(test.operator)) {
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

/** Where an import of `component` in `file` points, as an app-relative path. */
const importedFrom = (file: SourceFile, component: string, tree: RnTree): { path: string; name: string } | null => {
  let found: { path: string; name: string } | null = null;
  walk(file.ast, (node) => {
    if (found || node.type !== "ImportDeclaration" || !String(node.source.value).startsWith(".")) return;
    for (const spec of node.specifiers ?? []) {
      if (spec.local?.name !== component) continue;
      const base = normalize(join(dirname(file.path), node.source.value));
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
type Definitions = Map<string, Array<{ body: Node; code: string }>>;

const definitions = (files: SourceFile[]): Definitions => {
  const out: Definitions = new Map();
  for (const file of files) {
    const add = (name: string | undefined, body: Node) => {
      if (name && /^[A-Z]/.test(name)) out.set(name, [...(out.get(name) ?? []), { body, code: file.code }]);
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
const resolveComponent = (file: SourceFile, component: string | null, tree: RnTree, files: Map<string, SourceFile>, defined: Definitions): { body: Node; code: string } | null => {
  if (!component) return null;
  const target = importedFrom(file, component, tree);
  const source = target ? (files.get(target.path) ?? load(tree, target.path)) : file;
  if (target && source) files.set(target.path, source);
  const local = source ? componentBody(source.ast, target?.name ?? component) : null;
  if (local && source) return { body: local, code: source.code };
  const elsewhere = defined.get(component.split(".").pop()!) ?? [];
  return elsewhere.length === 1 ? elsewhere[0] : null;
};

const rootTestId = (file: SourceFile, component: string | null, tree: RnTree, known: Map<string, string>, files: Map<string, SourceFile>, defined: Definitions = new Map()): string | null => {
  const found = resolveComponent(file, component, tree, files, defined);
  if (!found) return null;
  let id: string | null = null;
  walk(found.body, (node) => {
    if (!id && node.type === "JSXAttribute" && ["testID", "nativeID"].includes(node.name?.name)) id = stringOf(node.value, known);
  });
  return id;
};

const NAVIGATING = new Set(["navigate", "replace", "reset", "push", "dispatch", "resetRoot"]);

/**
 * The routes a component navigates to on its own (a splash or loading screen that sends the user
 * on), each with the session the call is made in. Calls in JSX attributes (onPress and the like)
 * wait for the user and don't count. A call made under no session condition, beside calls that
 * are, is taken as the other session's; a session with no call stays on the component's screen.
 */
export const navigatesTo = (body: Node, code: string, known: Map<string, string>): Array<{ name: string; session: Session | null }> => {
  const out: Array<{ name: string; session: Session | null }> = [];
  walk(body, (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const callee = node.callee?.type === "Identifier" ? node.callee.name : (node.callee?.property?.name ?? "");
    if (!NAVIGATING.has(callee)) return;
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

const load = (tree: RnTree, path: string): SourceFile | null => {
  const code = tree.read(path);
  const ast = code === null ? null : parseSource(code, path);
  return ast ? { path, code: code!, ast } : null;
};

// --- React Navigation --------------------------------------------------------------------------

const KIND: Array<[RegExp, Route["kind"]]> = [
  [/Tab/, "tabs"],
  [/Drawer/, "drawer"],
  [/Stack/, "stack"],
];
const navigatorKind = (creator: string): Route["kind"] => KIND.find(([pattern]) => pattern.test(creator))?.[1] ?? "stack";

type Navigator = { id: string; kind: Route["kind"]; file: string; initial: string | null; routes: Route[] };

const reactNavigation = (files: SourceFile[], tree: RnTree, known: Map<string, string>, defined: Definitions): Navigator[] => {
  const navigators: Navigator[] = [];
  const cache = new Map(files.map((file) => [file.path, file]));
  // Which component renders which navigator, to nest them.
  const renders = new Map<string, string>();

  for (const file of files) {
    const local = new Map<string, Navigator>();
    walk(file.ast, (node, ancestors) => {
      if (node.type !== "VariableDeclarator" || node.init?.type !== "CallExpression") return;
      const creator = dotted(node.init.callee) ?? "";
      if (!/^create\w*Navigator$/.test(creator.split(".").pop() ?? "")) return;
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
              session: conditionSession(condition, file.code) ?? session, child: null, test_id: rootTestId(file, component, tree, known, cache, defined),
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
        navigator.initial ??= stringOf(attribute(node, "initialRouteName"), known);
        const owner = [...ancestors].reverse().find((a) => ["FunctionDeclaration", "VariableDeclarator", "ClassDeclaration"].includes(a.type));
        const ownerName = owner?.id?.name;
        if (ownerName) renders.set(ownerName, navigator.id);
      }
      if (member === "Screen") {
        const routeName = stringOf(attribute(node, "name"), known);
        if (!routeName) return;
        const componentAttr = attribute(node, "component");
        const component = componentAttr?.type === "JSXExpressionContainer" ? dotted(componentAttr.expression) : null;
        navigator.routes.push({
          name: routeName, navigator: navigator.id, kind: navigator.kind, component, file: file.path, line: node.loc?.start.line ?? 0,
          session: sessionAbove(node, ancestors, file.code), child: null, test_id: rootTestId(file, component, tree, known, cache, defined),
        });
      }
    });
  }
  for (const navigator of navigators)
    for (const route of navigator.routes) {
      const child = route.component ? (renders.get(route.component) ?? navigators.find((n) => n.id === route.component)?.id) : undefined;
      if (child && child !== navigator.id) route.child = child;
    }
  return navigators.filter((n) => n.routes.length > 0);
};

// --- Expo Router ---------------------------------------------------------------------------------

const expoRouter = (tree: RnTree, known: Map<string, string>): Navigator[] => {
  const dir = ["app", "src/app"].find((candidate) => tree.list(candidate).length > 0);
  if (!dir) return [];
  const files = tree.files(dir, (path) => SOURCE.test(path));
  const routeName = (path: string) => path.slice(dir.length + 1).replace(SOURCE, "");
  const protectedGroups = new Map<string, Session>();
  const redirects = new Map<string, Session>();
  for (const path of files.filter((p) => /(^|\/)_layout\.[jt]sx?$/.test(p))) {
    const file = load(tree, path);
    if (!file) continue;
    const base = dirname(routeName(path)) === "." ? "" : `${dirname(routeName(path))}/`;
    walk(file.ast, (node, ancestors) => {
      if (node.type === "JSXElement" && /\.Screen$/.test(jsxName(node.openingElement?.name) ?? "")) {
        const name = stringOf(attribute(node, "name"), known);
        const session = sessionAbove(node, ancestors, file.code);
        if (name && session) protectedGroups.set(`${base}${name}`, session);
      }
      // A layout that redirects away under a session condition serves the other session.
      if (node.type === "JSXElement" && jsxName(node.openingElement?.name) === "Redirect") {
        const session = sessionAbove(node, ancestors, file.code);
        if (session) redirects.set(base.replace(/\/$/, ""), session === "signed-in" ? "signed-out" : "signed-in");
      }
    });
  }
  const sessionOf = (name: string): Session | null => {
    const parts = name.split("/");
    for (let i = parts.length; i > 0; i--) {
      const prefix = parts.slice(0, i).join("/");
      const found = protectedGroups.get(prefix) ?? redirects.get(prefix);
      if (found) return found;
    }
    return redirects.get("") ?? null;
  };
  const cache = new Map<string, SourceFile>();
  const routes: Route[] = files
    .filter((path) => !/(^|\/)(_layout|\+[a-z-]+)\.[jt]sx?$/.test(path) && !/(^|\/)_/.test(routeName(path)) && !/\.(test|spec)\./.test(path))
    .map((path) => {
      const file = load(tree, path);
      if (file) cache.set(path, file);
      return {
        name: routeName(path), navigator: dir, kind: "files" as const, component: "default", file: path, line: 1,
        session: sessionOf(routeName(path)), child: null, test_id: file ? rootTestId(file, "default", tree, known, cache) : null,
      };
    });
  return [{ id: dir, kind: "files", file: dir, initial: null, routes }];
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
        if (name) routes.push({ name, navigator: "registered", kind: "registered", component, file: file.path, line: node.loc?.start.line ?? 0, session: null, child: null, test_id: rootTestId(file, component, tree, known, cache, defined) });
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
  const pairs = routes.filter((r) => r.test_id).map((r) => ({ id: r.test_id!, name: r.name.split("/").pop()!.replace(/[^A-Za-z0-9]/g, "") }));
  if (pairs.length < 2) return null;
  const counts = new Map<string, number>();
  for (const { id, name } of pairs) {
    const at = id.toLowerCase().indexOf(name.toLowerCase());
    if (at < 0) continue;
    const key = `${id.slice(0, at)}\u0000${id.slice(at + name.length)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const [best, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!best || count! * 2 < pairs.length || best === "\u0000") return null;
  const [before, after] = best.split("\u0000");
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `^${escape(before)}([A-Za-z0-9]+)${escape(after)}$`;
};

export const detectNavigation = (tree: RnTree, sourceDirs: string[], libraries: string[]): { facts: NavigationFacts; questions: Question[] } => {
  const paths = sourceDirs.flatMap((dir) => tree.files(dir, (path) => SOURCE.test(path) && !/\.(test|spec)\.|__tests__|\.d\.ts$/.test(path)));
  for (const entry of ["App.tsx", "App.ts", "App.jsx", "App.js", "index.js", "index.ts"]) if (tree.read(entry) !== null) paths.push(entry);
  const files = [...new Set(paths)].map((path) => load(tree, path)).filter((file): file is SourceFile => file !== null);
  const known = constants(files);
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
  const roots = navigators.filter((n) => !nested.has(n.id));
  const launch: NavigationFacts["launch"] = {};
  const hasSessions = routes.some((r) => r.session !== null);
  for (const session of ["signed-in", "signed-out"] as const) {
    let route: Route | undefined;
    if (library === "expo-router") route = expoIndex(routes, session) ?? routes.find((r) => r.session === session);
    else if (library === "wix-navigation") route = routes.find((r) => r.name === (session === "signed-out" ? wixRoots[0] : (wixRoots[1] ?? wixRoots[0])));
    else if (roots.length === 1) route = openingScreen(navigators, roots[0], hasSessions ? session : null);
    if (route) launch[session] = { value: { screen: route.name, test_id: route.test_id }, from: [`${route.file}:${route.line}`] };
  }
  // No screen rendered on a session condition: the launch screen may send each session on itself.
  if (!hasSessions && launch["signed-in"]) {
    const start = routes.find((r) => r.name === launch["signed-in"]!.value.screen);
    const file = start ? files.find((f) => f.path === start.file) : undefined;
    const found = start && file ? resolveComponent(file, start.component, tree, new Map(files.map((f) => [f.path, f])), defined) : null;
    const targets = found ? navigatesTo(found.body, found.code, known) : [];
    for (const session of ["signed-in", "signed-out"] as const) {
      const target = targets.find((t) => t.session === session);
      const route = target ? (routes.find((r) => r.name === target.name && r.navigator === start!.navigator) ?? routes.find((r) => r.name === target.name)) : undefined;
      const child = route?.child ? navigators.find((n) => n.id === route.child) : undefined;
      const lands = child ? (openingScreen(navigators, child, null) ?? route) : route;
      if (lands) launch[session] = { value: { screen: lands.name, test_id: lands.test_id }, from: [`${start!.file}:${start!.line}`, `${lands.file}:${lands.line}`] };
    }
  }
  const settled = launch["signed-in"]?.value.screen !== launch["signed-out"]?.value.screen;
  const pattern = screenTestIdPattern(routes);

  if (!library) questions.push({ id: "navigation", key: "launch", message: "no navigation library rn2native reads (React Navigation, Expo Router, Wix Navigation): set launch.signed-in and launch.signed-out" });
  else if (!routes.length) questions.push({ id: "routes", key: "launch", message: `${library} is a dependency, but no routes were found in the source: set launch.signed-in and launch.signed-out` });
  else if (roots.length > 1 && library === "react-navigation")
    questions.push({ id: "root-navigator", key: "launch", message: `several navigators aren't nested in another (${roots.map((r) => `${r.id} in ${r.file}`).join(", ")}): set launch.signed-in and launch.signed-out` });
  if (library && routes.length && !hasSessions && !settled && library !== "wix-navigation")
    questions.push({ id: "auth-gate", key: "launch.signed-out", message: `no screens are rendered on a sign-in condition, so signed-in and signed-out launch on ${launch["signed-in"]?.value.screen ?? "the same screen"}: confirm, or set launch.signed-out` });
  for (const session of ["signed-in", "signed-out"] as const)
    if (launch[session] && !launch[session]!.value.test_id)
      questions.push({ id: `launch-test-id-${session}`, key: `launch.${session}.test_id`, message: `the ${session} launch screen, ${launch[session]!.value.screen}, renders no testID rn2native can read: which test ID shows it has loaded?` });

  return { facts: { library, routes, launch, screen_test_id: pattern ? { value: pattern, from: routes.filter((r) => r.test_id).map((r) => r.file).slice(0, 5) } : null }, questions };
};
