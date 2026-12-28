// What the RN app's code does with its stack, beyond which libraries it lists: where its state
// lives (the stores), how it reaches its backend (the clients, the REST endpoints it calls, the
// GraphQL operations it sends), how a user signs in, and which storage keys hold the session.
// The parity probe, the hooks and the fixtures are built from this (docs/init.md).

import { type Node, type SourceFile, dotted, stringOf, walk } from "./ast.ts";

export type Store = { kind: "redux" | "zustand" | "mobx-state-tree" | "mobx" | "jotai" | "recoil"; name: string; file: string; line: number };
export type Client = { kind: "axios" | "apollo" | "urql" | "graphql-request" | "ky" | "fetch" | "supabase"; file: string; line: number; base_url: string | null };
export type Endpoint = { method: string; path: string; file: string; line: number; body?: string[] };
export type Operation = { name: string; type: "query" | "mutation" | "subscription"; variables: string[]; file: string; document: string };
export type SignIn = {
  kind: "graphql" | "rest" | "firebase" | "supabase" | "amplify" | "auth0" | "oauth" | "local";
  /** The GraphQL operation, or the REST endpoint (`POST /auth/login`). */
  call: string | null;
  variables: string[];
  file: string;
  line: number;
  /** Whether rn2native can sign in for the app: it must be able to write the session's storage. */
  seedable: boolean;
};
export type SessionKey = { key: string; store: "kv" | "secure"; file: string; line: number };

export type StackFacts = {
  stores: Store[];
  clients: Client[];
  endpoints: Endpoint[];
  operations: Operation[];
  sign_in: SignIn | null;
  session_keys: SessionKey[];
  /** Where the app renders React Navigation's NavigationContainer: the probe's route listener goes there. */
  navigation_root: { file: string; line: number } | null;
  /**
   * Storage keys that hold React Navigation's saved state (its state-persistence recipe): what screen
   * stack the app was on, which a native app doesn't store the same way, so journeys don't compare it.
   */
  navigation_state_keys: Array<{ key: string; file: string; line: number }>;
};

/** A constant named for navigation state persistence: `NAVIGATION_PERSISTENCE_KEY`, `PERSISTENCE_KEY`, `NAV_STATE_KEY`. */
const NAV_STATE_NAME = /^(NAV(IGATION)?_?)?PERSIST(ENCE)?_?KEY$|^NAV(IGATION)?_?(STATE|PERSIST(ENCE)?)(_?KEY)?$/i;
/** A storage key that reads as navigation state: `NAVIGATION_STATE`, `navigationState_v1`, `nav-state`. */
const NAV_STATE_KEY = /^nav(igation)?[_-]?state/i;

const at = (file: SourceFile, node: Node) => ({ file: file.path, line: node.loc?.start.line ?? 0 });

/** The names each file imports from each package: local name → [package, imported name]. */
const imports = (file: SourceFile): Map<string, [string, string]> => {
  const out = new Map<string, [string, string]>();
  walk(file.ast, (node) => {
    if (node.type !== "ImportDeclaration") return;
    for (const spec of node.specifiers ?? [])
      out.set(spec.local.name, [String(node.source.value), spec.type === "ImportDefaultSpecifier" ? "default" : spec.type === "ImportNamespaceSpecifier" ? "*" : (spec.imported?.name ?? spec.local.name)]);
  });
  return out;
};

/** The variable a call is assigned to: `const useCart = create(…)`. */
const assignedTo = (ancestors: Node[]): string | null => {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i];
    if (node.type === "VariableDeclarator") return node.id?.name ?? null;
    // `this.api = create(…)` in a class, or `api = create(…)`.
    if (node.type === "AssignmentExpression") return dotted(node.left) ?? null;
    if (["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression", "Program"].includes(node.type)) return null;
  }
  return null;
};

const objectProp = (object: Node | undefined, key: string): Node | undefined =>
  object?.type === "ObjectExpression" ? object.properties?.find((p: Node) => (p.key?.name ?? p.key?.value) === key)?.value : undefined;

/** An expression's source text, for a value that isn't a literal (`Config.API_URL`). */
const textOf = (file: SourceFile, node: Node | undefined) => (node ? file.code.slice(node.start, node.end) : null);

/** A URL's path, from a string or template: `${API}/users/${id}?x=1` → /users/:id. Null when it isn't a path. */
export const pathOf = (node: Node | undefined, known: Map<string, string>): string | null => {
  if (!node) return null;
  let text: string | null = null;
  if (node.type === "TemplateLiteral") {
    const parts: string[] = [];
    node.quasis.forEach((quasi: Node, i: number) => {
      parts.push(quasi.value.cooked ?? "");
      if (i < node.expressions.length) parts.push(i === 0 && quasi.value.cooked === "" ? "\u0000" : ":param");
    });
    text = parts.join("").replace(/^\u0000/, "");
  } else text = stringOf(node, known);
  if (!text) return null;
  const absolute = text.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  // A path relative to the client's base URL (`api.json`, `users/:param`), as axios resolves it; a
  // bare word (`items`) is more often a key than a path.
  const relative = !absolute.startsWith("/") && /^[\w.-]+(\/[\w.:-]*)*$/.test(absolute) && /\/|\.\w+$/.test(absolute);
  const path = relative ? `/${absolute}` : absolute;
  if (!path.startsWith("/") || path.length < 2) return null;
  // Name the params after the segment before them: /users/:param → /users/:id.
  return path.replace(/\/:param/g, "/:id").replace(/\/+$/, "");
};

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head"]);
const SIGN_IN_NAME = /^(log_?in|sign_?in|authenticate|auth|create_?session|token_?auth|obtain_?token)/i;
const SIGN_IN_PATH = /\/(log-?in|sign-?in|signin|login|auth(?:enticate)?|sessions?|token|oauth\/token)(\/|$)/i;
const SESSION_KEY = /token|jwt|session|refresh|auth|cookie|credential|api_?key|secret|bearer|e-?mail/i;
/** A session key that holds the token itself (not the refresh token or the e-mail). */
const TOKEN_KEY = (key: string) => !/refresh|e-?mail/i.test(key) && /token|jwt|session|auth|bearer|credential/i.test(key);
/** react-native-mmkv's hooks: `const [value, setValue] = useMMKVString(key)`; the setter writes the key. */
const MMKV_HOOK = /^useMMKV(String|Object|Boolean|Number|Buffer)$/;
const FUNCTION = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"]);

/**
 * Whether the function around a write (the last in `ancestors`) talks to no server: not async, and no
 * `await`, `.then`, `fetch` or HTTP-method call in it. A token written there is made up on the device,
 * as a demo or offline app's sign-in does.
 */
const offline = (ancestors: Node[]): boolean => {
  const fn = [...ancestors].reverse().find((a) => FUNCTION.has(a.type));
  if (!fn || fn.async) return false;
  let network = false;
  walk(fn.body, (inner) => {
    if (inner.type === "AwaitExpression") network = true;
    if (inner.type !== "CallExpression") return;
    const name = dotted(inner.callee) ?? inner.callee?.property?.name ?? "";
    const method = name.split(".").pop() ?? "";
    if (name === "fetch" || method === "then" || (HTTP_METHODS.has(method) && name.includes("."))) network = true;
  });
  return !network;
};

const OPERATION = /\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\(([^)]*)\))?/g;

/** The named operations in GraphQL text, with their variable names. */
export const graphqlOperations = (text: string, file: string): Operation[] =>
  [...text.matchAll(OPERATION)].map((m) => ({
    name: m[2],
    type: m[1] as Operation["type"],
    variables: [...(m[4] ?? "").matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].map((v) => v[1]),
    file,
    document: operationDocument(text, m.index ?? 0),
  }));

/** The operation's text from its keyword to its closing brace. */
const operationDocument = (text: string, start: number): string => {
  const open = text.indexOf("{", start);
  if (open < 0) return text.slice(start).trim();
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1).trim();
  }
  return text.slice(start).trim();
};

export const detectStack = (files: SourceFile[], known: Map<string, string>, graphqlFiles: Array<{ path: string; text: string }> = []): StackFacts => {
  const facts: StackFacts = { stores: [], clients: [], endpoints: [], operations: [], sign_in: null, session_keys: [], navigation_root: null, navigation_state_keys: [] };
  const signIns: SignIn[] = [];

  // Key-value store instances, wherever they're made: `export const storage = new MMKV()` is used from other files.
  const kvInstances = new Set<string>();
  for (const file of files)
    walk(file.ast, (node, ancestors) => {
      const made = node.type === "NewExpression" ? dotted(node.callee) : node.type === "CallExpression" ? dotted(node.callee) : null;
      if (made && ["MMKV", "createMMKV"].includes(made)) {
        const variable = assignedTo(ancestors);
        if (variable) kvInstances.add(variable);
      }
    });

  // react-native-mmkv's hooks hold a key each; their setters may be called from other files (through a context).
  const hookSetters = new Map<string, string>();
  for (const file of files) {
    const imported = imports(file);
    walk(file.ast, (node, ancestors) => {
      if (node.type !== "CallExpression") return;
      const callee = dotted(node.callee) ?? "";
      if (!MMKV_HOOK.test(callee) || imported.get(callee)?.[0] !== "react-native-mmkv") return;
      const key = stringOf(node.arguments?.[0], known);
      if (!key || !SESSION_KEY.test(key)) return;
      facts.session_keys.push({ key, store: "kv", ...at(file, node) });
      const parent = ancestors.at(-1);
      const setter = parent?.type === "VariableDeclarator" && parent.id?.type === "ArrayPattern" ? parent.id.elements?.[1] : null;
      if (setter?.type === "Identifier") hookSetters.set(setter.name, key);
    });
  }
  const localSignIns: SignIn[] = [];

  for (const file of files)
    walk(file.ast, (node) => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && ["ArrowFunctionExpression", "FunctionExpression"].includes(node.init?.type)) node.init.__name = node.id.name;
      if ((node.type === "ObjectProperty" || node.type === "ClassProperty") && ["ArrowFunctionExpression", "FunctionExpression"].includes(node.value?.type)) node.value.__name = node.key?.name;
      if ((node.type === "ObjectMethod" || node.type === "ClassMethod") && node.key?.name) node.__name = node.key.name;
    });
  // Storage wrappers: a function whose first parameter is the key of a store write is itself a store
  // write (`saveString(key, value) { mmkv.set(key, value) }`, called as `storage.saveString(KEYS.Token, …)`).
  const wrappers = new Map<string, "kv" | "secure">();
  const kvMethod = (method: string, object: string, pkg: string | undefined): "kv" | "secure" | null => {
    if ((["set", "setString"].includes(method) && kvInstances.has(object)) || (method === "setItem" && (object === "AsyncStorage" || /async-storage/.test(pkg ?? "")))) return "kv";
    if ((method === "setItemAsync" && pkg === "expo-secure-store") || (method === "setItem" && /encrypted-storage/.test(pkg ?? ""))) return "secure";
    return null;
  };
  for (const file of files) {
    const imported = imports(file);
    walk(file.ast, (node) => {
      const fn = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"].includes(node.type) ? node : null;
      const keyParam = fn?.params?.[0]?.type === "Identifier" ? fn.params[0].name : null;
      if (!fn || !keyParam) return;
      walk(fn.body, (inner) => {
        if (inner.type !== "CallExpression" || inner.arguments?.[0]?.type !== "Identifier" || inner.arguments[0].name !== keyParam) return;
        const callee = dotted(inner.callee) ?? "";
        const method = callee.split(".").pop() ?? "";
        const object = callee.split(".").slice(0, -1).join(".");
        const store = kvMethod(method, object, imported.get(object.split(".")[0])?.[0]);
        const name = fn.id?.name ?? (node as Node).__name;
        if (store && name) wrappers.set(name, store);
      });
    });
  }

  for (const file of files) {
    const imported = imports(file);
    const from = (name: string | null | undefined) => (name ? imported.get(name.split(".")[0])?.[0] : undefined);
    const axiosNames = new Set<string>([...imported].filter(([, [pkg]]) => pkg === "axios").map(([local]) => local));
    // apisauce wraps axios: its `create` makes an instance whose `.axiosInstance` is axios's.
    const apisauceNames = new Set<string>([...imported].filter(([, [pkg]]) => pkg === "apisauce").map(([local]) => local));
    const kvNames = new Set<string>([...[...imported].filter(([, [pkg]]) => /async-storage|react-native-mmkv/.test(pkg)).map(([local]) => local), ...kvInstances]);

    walk(file.ast, (node, ancestors) => {
      if (node.type === "JSXOpeningElement" && node.name?.name === "NavigationContainer" && !facts.navigation_root) facts.navigation_root = at(file, node);
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && NAV_STATE_NAME.test(node.id.name)) {
        const key = stringOf(node.init, known);
        if (key) facts.navigation_state_keys.push({ key, ...at(file, node) });
      }
      if (node.type === "TaggedTemplateExpression" && ["gql", "graphql"].includes(dotted(node.tag) ?? "")) {
        facts.operations.push(...graphqlOperations(node.quasi.quasis.map((q: Node) => q.value.cooked ?? "").join(""), file.path));
        return;
      }
      if (node.type === "NewExpression") {
        const name = dotted(node.callee) ?? "";
        if (name === "ApolloClient" || name === "HttpLink") {
          const uri = objectProp(node.arguments[0], "uri");
          if (name === "ApolloClient") facts.clients.push({ kind: "apollo", ...at(file, node), base_url: uri ? (stringOf(uri, known) ?? textOf(file, uri)) : null });
          else if (facts.clients.at(-1)?.kind === "apollo" && !facts.clients.at(-1)!.base_url) facts.clients.at(-1)!.base_url = stringOf(uri, known) ?? textOf(file, uri);
        }
        if (name === "MMKV" || from(name) === "react-native-mmkv") {
          const variable = assignedTo(ancestors);
          if (variable) kvNames.add(variable);
        }
        return;
      }
      if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
      const callee = dotted(node.callee) ?? "";
      const method = (callee ? callee.split(".").pop() : node.callee?.property?.name) ?? "";
      const object = callee.split(".").slice(0, -1).join(".");
      const args = node.arguments ?? [];

      // A token set on the device, with no server: the app signs in locally (a demo, or offline).
      const hookKey = hookSetters.get(callee);
      if (hookKey && TOKEN_KEY(hookKey) && args.length && offline(ancestors))
        localSignIns.push({ kind: "local", call: callee, variables: [], ...at(file, node), seedable: true });

      // Stores.
      if (["configureStore", "createStore"].includes(callee) && /redux/.test(from(callee) ?? "redux"))
        facts.stores.push({ kind: "redux", name: assignedTo(ancestors) ?? "store", ...at(file, node) });
      if ((from(callee) === "zustand" || (node.callee?.type === "CallExpression" && from(dotted(node.callee.callee)) === "zustand")) && assignedTo(ancestors))
        facts.stores.push({ kind: "zustand", name: assignedTo(ancestors)!, ...at(file, node) });
      if (callee === "types.model" && from("types") === "mobx-state-tree") {
        const name = stringOf(args[0], known);
        if (name && /root/i.test(name)) facts.stores.push({ kind: "mobx-state-tree", name, ...at(file, node) });
      }
      if (["makeAutoObservable", "makeObservable"].includes(callee)) {
        const owner = [...ancestors].reverse().find((a) => a.type === "ClassDeclaration" || a.type === "ClassExpression");
        if (owner?.id?.name) facts.stores.push({ kind: "mobx", name: owner.id.name, ...at(file, node) });
      }
      if (["atom", "atomWithStorage"].includes(callee) && /jotai/.test(from(callee) ?? "")) facts.stores.push({ kind: "jotai", name: assignedTo(ancestors) ?? "atom", ...at(file, node) });
      if (callee === "atom" && from(callee) === "recoil") facts.stores.push({ kind: "recoil", name: assignedTo(ancestors) ?? "atom", ...at(file, node) });

      // Clients.
      if ((method === "create" && (axiosNames.has(object) || apisauceNames.has(object))) || (callee === "create" && apisauceNames.has("create"))) {
        const base = objectProp(args[0], "baseURL");
        facts.clients.push({ kind: "axios", ...at(file, node), base_url: base ? (stringOf(base, known) ?? textOf(file, base)) : null });
        const variable = assignedTo(ancestors);
        if (variable) axiosNames.add(variable);
      }
      if (callee === "createClient" && from(callee) === "urql") facts.clients.push({ kind: "urql", ...at(file, node), base_url: stringOf(objectProp(args[0], "url"), known) });
      if (callee === "createClient" && from(callee) === "@supabase/supabase-js") facts.clients.push({ kind: "supabase", ...at(file, node), base_url: stringOf(args[0], known) ?? textOf(file, args[0]) });
      if (callee === "GraphQLClient" || (callee === "request" && from(callee) === "graphql-request")) facts.clients.push({ kind: "graphql-request", ...at(file, node), base_url: stringOf(args[0], known) });

      // REST calls: axios (or an instance), ky, fetch.
      if (HTTP_METHODS.has(method) && (axiosNames.has(object) || from(object) === "ky" || /(^|\.)(api|client|http|axios)$/i.test(object))) {
        const path = pathOf(args[0], known);
        const body = args[1]?.type === "ObjectExpression" ? args[1].properties.map((p: Node) => p.key?.name ?? p.key?.value).filter(Boolean) : undefined;
        if (path) facts.endpoints.push({ method: method.toUpperCase(), path, ...at(file, node), ...(body ? { body } : {}) });
      }
      if (callee === "fetch") {
        if (!facts.clients.some((c) => c.kind === "fetch")) facts.clients.push({ kind: "fetch", ...at(file, node), base_url: null });
        const path = pathOf(args[0], known);
        const verb = stringOf(objectProp(args[1], "method"), known)?.toUpperCase() ?? "GET";
        if (path) facts.endpoints.push({ method: verb, path, ...at(file, node) });
      }

      // Signing in.
      if (method === "signInWithEmailAndPassword") signIns.push({ kind: "firebase", call: callee || method, variables: ["email", "password"], ...at(file, node), seedable: false });
      if (callee.endsWith("auth.signInWithPassword")) signIns.push({ kind: "supabase", call: "auth.signInWithPassword", variables: ["email", "password"], ...at(file, node), seedable: true });
      if ((callee === "signIn" && /aws-amplify/.test(from(callee) ?? "")) || callee === "Auth.signIn") signIns.push({ kind: "amplify", call: callee, variables: ["username", "password"], ...at(file, node), seedable: false });
      if (method === "authorize" && /auth0|app-auth/.test(from(object) ?? from(callee) ?? "")) signIns.push({ kind: from(object) === "react-native-app-auth" ? "oauth" : "auth0", call: callee, variables: [], ...at(file, node), seedable: false });

      // Session keys written to storage.
      const wrapped = wrappers.get(method);
      const kvWrite = (["set", "setString"].includes(method) && kvNames.has(object)) || (method === "setItem" && (kvNames.has(object) || object === "AsyncStorage")) || wrapped === "kv";
      const secureWrite = wrapped === "secure" || (method === "setItemAsync" && from(object) === "expo-secure-store") || (method === "setItem" && /encrypted-storage/.test(from(object) ?? "")) || (method === "setGenericPassword" && from(object) === "react-native-keychain");
      if (kvWrite || secureWrite) {
        const key = method === "setGenericPassword" ? "keychain" : stringOf(args[0], known);
        if (key && SESSION_KEY.test(key)) facts.session_keys.push({ key, store: secureWrite ? "secure" : "kv", ...at(file, node) });
        if (key && NAV_STATE_KEY.test(key)) facts.navigation_state_keys.push({ key, ...at(file, node) });
        if (key && kvWrite && TOKEN_KEY(key) && offline(ancestors)) localSignIns.push({ kind: "local", call: callee, variables: [], ...at(file, node), seedable: true });
      }
    });
  }
  for (const graphql of graphqlFiles) facts.operations.push(...graphqlOperations(graphql.text, graphql.path));

  // The app's own sign-in: a GraphQL mutation or a REST POST that looks like one.
  for (const operation of facts.operations)
    if (operation.type === "mutation" && SIGN_IN_NAME.test(operation.name)) signIns.push({ kind: "graphql", call: operation.name, variables: operation.variables, file: operation.file, line: 0, seedable: true });
  for (const endpoint of facts.endpoints)
    if (endpoint.method === "POST" && SIGN_IN_PATH.test(endpoint.path)) signIns.push({ kind: "rest", call: `POST ${endpoint.path}`, variables: endpoint.body ?? [], file: endpoint.file, line: endpoint.line, seedable: true });

  // A sign-in that talks to a server wins: a local write may only be a cache of what it returned.
  facts.sign_in = signIns[0] ?? localSignIns[0] ?? null;
  const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map((item) => [key(item), item])).values()];
  facts.endpoints = unique(facts.endpoints, (e) => `${e.method} ${e.path}`);
  facts.operations = unique(facts.operations, (o) => o.name);
  facts.session_keys = unique(facts.session_keys, (k) => `${k.store}:${k.key}`);
  facts.stores = unique(facts.stores, (s) => `${s.kind}:${s.name}`);
  // Only an app on React Navigation saves its state; elsewhere such a name is a coincidence.
  const usesReactNavigation = facts.navigation_root !== null || files.some((file) => [...imports(file).values()].some(([pkg]) => pkg.startsWith("@react-navigation/")));
  facts.navigation_state_keys = usesReactNavigation ? unique(facts.navigation_state_keys, (k) => k.key) : [];
  return facts;
};

const ACTIONS = /^(log-?in|log-?out|sign-?in|sign-?out|signin|signout|register|refresh|verify|reset|confirm|search|token|logout|login|subscribe|unsubscribe|checkout|upload|send|resend)$/i;

/** English plural to singular, for the common endings. */
export const singular = (word: string) => {
  if (/ies$/i.test(word)) return word.replace(/ies$/i, "y");
  if (/(ss|us|is)$/i.test(word)) return word;
  if (/(ch|sh|x|z|ss)es$/i.test(word)) return word.replace(/es$/i, "");
  if (/(sses|oes)$/i.test(word)) return word.replace(/es$/i, "");
  return word.replace(/s$/i, "");
};

/**
 * A REST endpoint's name: the verb and the resources, singular but for a list. GET /users/:id/posts
 * → GetUserPosts, GET /products/:id → GetProduct, POST /auth/login → AuthLogin.
 */
export const endpointName = (method: string, path: string): string => {
  const segments = path.split("/").filter((segment) => segment && !/^v\d+$|^api$/i.test(segment));
  const endsWithId = segments.at(-1)?.startsWith(":") ?? false;
  const words = segments
    .filter((segment) => !segment.startsWith(":"))
    .map((segment) => segment.replace(/[^A-Za-z0-9]+(.)/g, (_, c: string) => c.toUpperCase()))
    .map((word, i, all) => (i < all.length - 1 || endsWithId ? singular(word) : word))
    .map((word) => word[0].toUpperCase() + word.slice(1));
  const action = ACTIONS.test(segments.at(-1) ?? "");
  const verb = action ? "" : ({ GET: "Get", POST: "Create", PUT: "Update", PATCH: "Update", DELETE: "Delete", HEAD: "Head" }[method] ?? method);
  return verb + words.join("");
};
