// What rn2native init writes for the app's stack: the project hooks (docs/hooks.md) and the RN
// parity probe (docs/parity-probe.md), each built from what the analysis found. They're starting
// points, marked for review: init reads the code statically, and a person or an agent confirms
// what it couldn't (a token's format, which state fields matter).

import type { Analysis } from "./index.ts";
import type { Operation, SignIn } from "./stack.ts";

export type ScaffoldFile = { path: string; content: string; executable?: boolean };

const json = (value: unknown) => JSON.stringify(value, null, 2);
const header = (lines: string[]) => lines.map((line) => `// ${line}`.trimEnd()).join("\n");

/** What a session key holds, from its name. */
export const keyRole = (key: string): "refresh" | "email" | "token" | null =>
  /refresh/i.test(key) ? "refresh" : /e-?mail/i.test(key) ? "email" : /token|jwt|session|auth|bearer|credential/i.test(key) ? "token" : null;

/** What a sign-in variable or field takes from the account. */
export const variableRole = (name: string): "email" | "password" | null =>
  /pass/i.test(name) ? "password" : /e-?mail|user_?name|login|identifier|phone/i.test(name) ? "email" : null;

const storeName = (analysis: Analysis) => (analysis.stack.storage.value?.kind === "async-storage" ? "default" : (analysis.stack.storage.value?.mmkv?.instances?.[0] ?? "mmkv.default"));

/** A literal base URL, or null when the code reads it at run time (`Config.API_URL`). */
const literalUrl = (url: string | null | undefined) => (url && /^https?:\/\//.test(url) ? url.replace(/\/+$/, "") : null);

// --- sign-in -----------------------------------------------------------------------------------------

const SIGN_IN_RUNTIME = `
const text = (value) => ({ type: "string", value });

/** The first string under a key matching \`pattern\`, anywhere in the response. */
const find = (value, pattern) => {
  if (!value || typeof value !== "object") return null;
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === "string" && pattern.test(key)) return inner;
    const deeper = find(inner, pattern);
    if (deeper) return deeper;
  }
  return null;
};

const print = (value) => process.stdout.write(JSON.stringify(value));
const fail = (status, message) => print({ failure: { status, message } });

let input = "";
process.stdin.on("data", (chunk) => (input += chunk)).on("end", async () => {
  const { account } = JSON.parse(input);
  const email = account.MAESTRO_TEST_EMAIL;
  const password = account.MAESTRO_TEST_PASSWORD;
  if (!BASE_URL) return fail("INFRA", "the API's base URL isn't known: set RN2NATIVE_API_URL");
  let response;
  try {
    response = await fetch(REQUEST.url, { method: "POST", headers: REQUEST.headers, body: JSON.stringify(REQUEST.body(email, password)), signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    return fail("INFRA", \`couldn't reach the server: \${error.cause?.code ?? error.name}\`);
  }
  const body = await response.json().catch(() => null);
  if (response.status === 401 || response.status === 403 || body?.errors?.length) return fail("FAIL", \`the server refused the test account (HTTP \${response.status})\`);
  if (!response.ok) return fail("INFRA", \`sign-in answered HTTP \${response.status}\`);
  const token = find(body, TOKEN);
  if (!token) return fail("INFRA", "no token in the sign-in response: adjust TOKEN in this hook");
  const refresh = find(body, REFRESH);
  const values = { token: FORMAT_TOKEN(token), refresh, email };
  const store = Object.fromEntries(Object.entries(SESSION_KEYS).filter(([, role]) => values[role]).map(([key, role]) => [key, text(values[role])]));
  print({ seed: { schema: "rn2native-storage/1", kind: STORAGE, stores: { [STORE]: store } }, secrets: [token, refresh].filter(Boolean) });
});
`;

/** The sign-in hook, for a sign-in rn2native can seed; null otherwise. */
export const signInHook = (analysis: Analysis): ScaffoldFile | null => {
  const code = analysis.stack.code;
  const signIn: SignIn | null = code?.sign_in ?? null;
  if (!signIn?.seedable || !analysis.stack.storage.value) return null;
  const keys = Object.fromEntries((code?.session_keys ?? []).filter((k) => k.store === "kv" && keyRole(k.key)).map((k) => [k.key, keyRole(k.key)]));
  const operation: Operation | undefined = code?.operations.find((o) => o.name === signIn.call);
  const client = code?.clients.find((c) => (signIn.kind === "graphql" ? ["apollo", "urql", "graphql-request"].includes(c.kind) : signIn.kind === "supabase" ? c.kind === "supabase" : ["axios", "fetch", "ky"].includes(c.kind)));
  const base = literalUrl(client?.base_url);
  const variables = (signIn.variables.length ? signIn.variables : ["email", "password"]).map((name) => [name, variableRole(name)] as const);
  const valueOf = (role: string | null) => (role === "email" ? "email" : role === "password" ? "password" : "null /* TODO: what does this take? */");
  const bodyEntries = variables.map(([name, role]) => `${JSON.stringify(name)}: ${valueOf(role)}`).join(", ");

  let request: string;
  if (signIn.kind === "graphql") {
    request = `const DOCUMENT = ${JSON.stringify(operation?.document ?? `mutation ${signIn.call} { TODO }`)};
const REQUEST = {
  url: BASE_URL,
  headers: { "content-type": "application/json" },
  body: (email, password) => ({ operationName: ${JSON.stringify(signIn.call)}, query: DOCUMENT, variables: { ${bodyEntries} } }),
};`;
  } else if (signIn.kind === "supabase") {
    request = `const ANON_KEY = process.env.RN2NATIVE_SUPABASE_ANON_KEY;
const REQUEST = {
  url: \`\${BASE_URL}/auth/v1/token?grant_type=password\`,
  headers: { "content-type": "application/json", apikey: ANON_KEY ?? "" },
  body: (email, password) => ({ email, password }),
};`;
  } else {
    const path = signIn.call?.replace(/^POST\s+/, "") ?? "/auth/login";
    request = `const REQUEST = {
  url: \`\${BASE_URL}${path}\`,
  headers: { "content-type": "application/json" },
  body: (email, password) => ({ ${bodyEntries} }),
};`;
  }
  // Supabase keeps its session as one JSON value under sb-<project>-auth-token.
  const supabaseKey = signIn.kind === "supabase" && base ? `sb-${new URL(base).hostname.split(".")[0]}-auth-token` : null;
  const sessionKeys = supabaseKey ? { [supabaseKey]: "token" } : keys;
  const content = `#!/usr/bin/env node
${header([
  `Generated by rn2native init: signs the test account in the way the RN app does, from`,
  `${signIn.file}:${signIn.line} (${signIn.kind}${signIn.call ? `: ${signIn.call}` : ""}). Input and output: docs/hooks.md#sign-in.`,
  "",
  "REVIEW before relying on it. Read the RN app's sign-in and check:",
  "- the request (URL, body) is the one the app sends;",
  "- TOKEN and REFRESH find the right fields in the response;",
  "- FORMAT_TOKEN stores the token the way the app does (a prefix such as \"Bearer \", or JSON);",
  "- SESSION_KEYS are every key the app writes when a user signs in, and what each holds.",
])}

const BASE_URL = process.env.RN2NATIVE_API_URL ?? ${JSON.stringify(signIn.kind === "supabase" ? base : base)};${client?.base_url && !base ? ` // the app reads ${client.base_url}` : ""}
${request}
const TOKEN = /^(access_?)?token$|^jwt$|^id_?token$|^session_?token$/i;
const REFRESH = /refresh/i;
const FORMAT_TOKEN = (token) => ${supabaseKey ? "token /* TODO: Supabase stores the whole session JSON: return JSON.stringify(body) */" : "token"};
const STORAGE = ${JSON.stringify(analysis.stack.storage.value.kind)};
const STORE = ${JSON.stringify(storeName(analysis))};
/** The storage keys the app writes at sign-in, and what each holds. */
const SESSION_KEYS = ${json(sessionKeys)};
${SIGN_IN_RUNTIME}`;
  return { path: ".rn2native/hooks/sign-in", content, executable: true };
};

// --- rn-state and rn-persisted -------------------------------------------------------------------------

const VOLATILE = String.raw`/^(id|_id|uuid|key|cursor|etag|createdAt|updatedAt|deletedAt|timestamp|.*(At|_at|Time|_time|Date|_date)|token|accessToken|refreshToken|jwt|password|sessionId|requestId|lastFetched|fetchedAt|version)$/i`;

const PROJECT = `
/** \`value\` without volatile fields, lists of plain values sorted, so two runs compare equal. */
const project = (value) => {
  if (Array.isArray(value)) {
    const items = value.map(project);
    return items.every((item) => item === null || typeof item !== "object") ? [...items].sort() : items;
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !VOLATILE.test(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, inner]) => [key, project(inner)]),
  );
};

const read = (handle) => {
  let input = "";
  process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => process.stdout.write(JSON.stringify(handle(JSON.parse(input)))));
};
`;

export const rnStateHook = (analysis: Analysis): ScaffoldFile => {
  const stores = analysis.stack.code?.stores ?? [];
  return {
    path: ".rn2native/hooks/rn-state",
    executable: true,
    content: `#!/usr/bin/env node
${header([
  "Generated by rn2native init: makes the RN probe's state comparable with the native app's",
  "(docs/hooks.md#rn-state). The probe records { route, stores }" + (stores.length ? `, from ${stores.map((s) => `${s.kind} ${s.name}`).join(", ")}.` : "."),
  "",
  "REVIEW like a test: keep what users see and what the app decides on, and drop what changes",
  "from run to run. As generated it keeps every store field but ids, timestamps and tokens, which",
  "is usually too much: narrow it to the fields the native app's probe also records.",
])}

const VOLATILE = ${VOLATILE};
${PROJECT}
read(({ state }) => ({
  schema: "rn2native-parity-state/1",
  route: state.route?.current ?? state.route ?? null,
  ...project(state.stores ?? {}),
}));
`,
  };
};

export const rnPersistedHook = (analysis: Analysis): ScaffoldFile => {
  const sessionKeys = (analysis.stack.code?.session_keys ?? []).map((k) => k.key);
  const navigationKeys = (analysis.stack.code?.navigation_state_keys ?? []).map((k) => k.key);
  return {
    path: ".rn2native/hooks/rn-persisted",
    executable: true,
    content: `#!/usr/bin/env node
${header([
  "Generated by rn2native init: makes what a journey stored comparable (docs/hooks.md#rn-persisted).",
  "Each stored value that holds JSON is compared parsed; the session's keys, saved navigation state and volatile fields are left out.",
  "",
  "REVIEW like a test: keep the keys that hold what the user did (progress, settings, drafts).",
])}

const SESSION_KEYS = new Set(${JSON.stringify(sessionKeys)});
// React Navigation's saved screen stack: the native app keeps its own, in its own form.
const NAVIGATION_KEYS = new Set(${JSON.stringify(navigationKeys)});
const VOLATILE = ${VOLATILE};
${PROJECT}
const parse = (entry) => {
  if (entry?.type !== "string") return entry?.value ?? null;
  try {
    return JSON.parse(entry.value);
  } catch {
    return entry.value;
  }
};

read(({ dump }) => ({
  schema: "rn2native-parity-persisted/1",
  ...Object.fromEntries(
    Object.entries(dump.stores ?? {})
      .filter(([name]) => !name.includes("rn2native-probe"))
      .map(([name, store]) => [name, project(Object.fromEntries(Object.entries(store).filter(([key]) => !SESSION_KEYS.has(key) && !NAVIGATION_KEYS.has(key)).map(([key, entry]) => [key, parse(entry)])))]),
  ),
}));
`,
  };
};

// --- the RN probe ------------------------------------------------------------------------------------

/** The RN probe for the app's storage, state, navigation and network clients. */
export const rnProbe = (analysis: Analysis, endpoints: Array<{ name: string; method: string; path: string }> = []): ScaffoldFile[] => {
  const storage = analysis.stack.storage.value?.kind;
  const mmkvVersion = Number((analysis.libraries.find((l) => l.package === "react-native-mmkv")?.version ?? "").match(/\d+/)?.[0] ?? 0);
  const code = analysis.stack.code;
  const kinds = new Set(code?.stores.map((s) => s.kind));
  const clients = new Set(code?.clients.map((c) => c.kind));
  const router = analysis.navigation?.library;
  const lines: string[] = [];
  const add = (...chunk: string[]) => lines.push(...chunk, "");

  add(
    header([
      "Generated by rn2native init: the RN app's parity probe (docs/parity-probe.md). It records the",
      "app's state and requests for rn2native, and reads the clock and response mocks rn2native sets.",
      "Add it to the RN app's E2E build only: PROBE.md, next to this file, says where to wire it in.",
    ]),
  );
  if (storage === "async-storage") add('import AsyncStorage from "@react-native-async-storage/async-storage";');
  else add(mmkvVersion >= 4 ? 'import { createMMKV } from "react-native-mmkv";' : 'import { MMKV } from "react-native-mmkv";');
  if (kinds.has("mobx-state-tree")) add('import { getSnapshot, onSnapshot } from "mobx-state-tree";');
  if (kinds.has("mobx")) add('import { reaction, toJS } from "mobx";');
  if (clients.has("apollo")) add('import { ApolloLink, Observable } from "@apollo/client";');

  // Storage of the records.
  if (storage === "async-storage")
    add(
      'const PREFIX = "rn2native-probe:";',
      "const cache: Record<string, string | undefined> = {};",
      "const write = (key: string, value: string) => {",
      "  cache[key] = value;",
      "  void AsyncStorage.setItem(PREFIX + key, value);",
      "};",
      "/** Reads the clock and mocks rn2native seeded. Await it before the app renders. */",
      "export const loadProbe = async () => {",
      '  for (const key of ["config.clock", "config.mocks"]) cache[key] = (await AsyncStorage.getItem(PREFIX + key)) ?? undefined;',
      "};",
      "const readKey = (key: string) => cache[key];",
    );
  else
    add(
      mmkvVersion >= 4 ? 'const store = createMMKV({ id: "rn2native-probe" });' : 'const store = new MMKV({ id: "rn2native-probe" });',
      "const write = (key: string, value: string) => store.set(key, value);",
      "const readKey = (key: string) => store.getString(key);",
      "export const loadProbe = async () => {};",
    );

  add(
    "/** The clock rn2native set: the app's clock starts here and runs on (null: the real clock). */",
    'export const clockStart = (): string | null => readKey("config.clock") ?? null;',
    "",
    "type Mocks = { hold?: string[]; empty?: string[]; fail?: string[]; access?: unknown; backup?: unknown };",
    'export const mocks = (): Mocks => JSON.parse(readKey("config.mocks") ?? "{}");',
    "",
    "// --- state ---",
    "let route: unknown = null;",
    "const sources: Record<string, () => unknown> = {};",
    "let pending: ReturnType<typeof setTimeout> | null = null;",
    "/** Writes { route, stores } a moment after the last change. */",
    "export const recordState = () => {",
    "  if (pending) clearTimeout(pending);",
    "  pending = setTimeout(() => {",
    "    const stores = Object.fromEntries(Object.entries(sources).map(([name, read]) => [name, read()]));",
    '    write("state.json", JSON.stringify({ route, stores }));',
    "  }, 150);",
    "};",
  );
  if (kinds.has("redux"))
    add(
      "/** Records a Redux store's state: attachRedux(store). */",
      "export const attachRedux = (store: { getState: () => unknown; subscribe: (listener: () => void) => unknown }, name = \"redux\") => {",
      "  sources[name] = () => store.getState();",
      "  store.subscribe(recordState);",
      "  recordState();",
      "};",
    );
  if (kinds.has("zustand"))
    add(
      "/** Records Zustand stores: attachZustand({ notes: useNotes, … }). */",
      "export const attachZustand = (hooks: Record<string, { getState: () => unknown; subscribe: (listener: () => void) => unknown }>) => {",
      "  for (const [name, hook] of Object.entries(hooks)) {",
      "    sources[name] = () => JSON.parse(JSON.stringify(hook.getState()));",
      "    hook.subscribe(recordState);",
      "  }",
      "  recordState();",
      "};",
    );
  if (kinds.has("mobx-state-tree"))
    add(
      "/** Records a MobX State Tree root: attachTree(rootStore). */",
      "export const attachTree = (root: object, name = \"root\") => {",
      "  sources[name] = () => getSnapshot(root as never);",
      "  onSnapshot(root as never, recordState);",
      "  recordState();",
      "};",
    );
  if (kinds.has("mobx"))
    add(
      "/** Records MobX stores: attachMobx({ cart: cartStore, … }). */",
      "export const attachMobx = (stores: Record<string, object>) => {",
      "  for (const [name, value] of Object.entries(stores)) {",
      "    sources[name] = () => toJS(value);",
      "    reaction(() => JSON.stringify(toJS(value)), recordState);",
      "  }",
      "  recordState();",
      "};",
    );
  if (!kinds.size || kinds.has("jotai") || kinds.has("recoil"))
    add(
      "/** Records any other state: attachState(\"name\", () => value), and call recordState() when it changes. */",
      "export const attachState = (name: string, read: () => unknown) => {",
      "  sources[name] = read;",
      "  recordState();",
      "};",
    );
  if (router === "expo-router")
    add(
      "/** Expo Router: call from the root layout with usePathname()'s value. */",
      "export const recordRoute = (pathname: string) => {",
      "  route = { current: pathname };",
      "  recordState();",
      "};",
    );
  else
    add(
      "/** React Navigation: <NavigationContainer onStateChange={recordNavigation} onReady={…}>. */",
      "export const recordNavigation = (state: { index: number; routes: Array<{ name: string; state?: unknown }> } | undefined) => {",
      "  const path: string[] = [];",
      "  let node = state;",
      "  while (node) {",
      "    const current = node.routes[node.index];",
      "    path.push(current.name);",
      "    node = current.state as typeof node;",
      "  }",
      "  route = { current: path.at(-1) ?? null, path };",
      "  recordState();",
      "};",
    );

  // Network.
  add(
    "// --- network ---",
    "const trace: string[] = [];",
    "const SECRET = /pass(word)?|token|jwt|secret|authorization|cookie/i;",
    "const redact = (value: unknown): unknown =>",
    "  Array.isArray(value) ? value.map(redact) : value && typeof value === \"object\" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET.test(k) ? \"<redacted>\" : redact(v)])) : value;",
    "export const recordRequest = (line: Record<string, unknown>) => {",
    "  trace.push(JSON.stringify(redact({ ...line, route: (route as { current?: unknown } | null)?.current ?? null })));",
    '  write("network-trace.jsonl", trace.slice(-1000).join("\\n"));',
    "};",
    "",
    "/** The endpoints shared/api/endpoints.json names, so mocks and traces use the same names as native. */",
    `const ENDPOINTS: Array<{ name: string; method: string; path: string }> = ${JSON.stringify(endpoints)};`,
    "export const endpointName = (method: string, url: string): string => {",
    '  const path = url.replace(/^https?:\\/\\/[^/]+/, "").split("?")[0];',
    "  // The path may carry the base URL's own prefix (/api/v1…): match the endpoint at its end.",
    "  const hit = ENDPOINTS.find((e) => e.method === method.toUpperCase() && new RegExp(`(^|/)${e.path.replace(/^\\//, \"\").replace(/:[^/]+/g, \"[^/]+\")}$`).test(path));",
    '  return hit?.name ?? `${method.toUpperCase()} ${path.replace(/\\/(\\d+|[0-9a-f-]{16,})(?=\\/|$)/gi, "/:id")}`;',
    "};",
    "",
    "/** Empties the top-level lists of a response (the `empty` mock). */",
    "const emptied = (value: unknown): unknown =>",
    "  Array.isArray(value) ? [] : value && typeof value === \"object\" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? [] : v && typeof v === \"object\" ? emptied(v) : v])) : value;",
  );
  if (clients.has("apollo"))
    add(
      "/** Apollo: put first in the client's link chain: ApolloLink.from([probeLink, httpLink]). */",
      "export const probeLink = new ApolloLink((operation, forward) => {",
      "  const name = operation.operationName;",
      "  const type = (operation.query.definitions[0] as { operation?: string }).operation ?? null;",
      "  const line = { operationName: name, operationType: type, variables: operation.variables };",
      "  const m = mocks();",
      "  if (m.hold?.includes(name)) {",
      "    recordRequest({ ...line, errors: null, mocked: true });",
      "    return new Observable(() => {});",
      "  }",
      "  if (m.fail?.includes(name)) {",
      "    recordRequest({ ...line, errors: [{ message: \"mocked failure\" }], mocked: true });",
      "    return new Observable((observer) => observer.error(new Error(\"rn2native mock: fail\")));",
      "  }",
      "  return forward(operation).map((result) => {",
      "    const data = m.empty?.includes(name) ? emptied(result.data) : result.data;",
      "    recordRequest({ ...line, errors: result.errors ?? null, mocked: Boolean(m.empty?.includes(name)) });",
      "    return { ...result, data } as typeof result;",
      "  });",
      "});",
    );
  if (clients.has("axios"))
    add(
      "/** axios: attachAxios(api) for each instance the app makes (an apisauce instance too: its axiosInstance is attached). */",
      "type AxiosLike = { interceptors: { request: { use: (f: (c: any) => any) => unknown }; response: { use: (ok: (r: any) => any, err: (e: any) => any) => unknown } } };",
      "export const attachAxios = (client: AxiosLike | { axiosInstance: AxiosLike }) => {",
      "  const instance = \"axiosInstance\" in client ? client.axiosInstance : client;",
      "  instance.interceptors.request.use((config) => {",
      "    const name = endpointName(config.method ?? \"get\", `${config.baseURL ?? \"\"}${config.url ?? \"\"}`);",
      "    const m = mocks();",
      "    if (m.hold?.includes(name)) return new Promise(() => {});",
      "    if (m.fail?.includes(name)) return Promise.reject(Object.assign(new Error(\"rn2native mock: fail\"), { config, rn2nativeMock: name }));",
      "    return config;",
      "  });",
      "  const line = (config: any, status: number | null) => ({",
      "    kind: \"http\", method: (config.method ?? \"get\").toUpperCase(), url: `${config.baseURL ?? \"\"}${config.url ?? \"\"}`,",
      "    body: typeof config.data === \"string\" ? JSON.parse(config.data || \"null\") : config.data ?? null, status,",
      "  });",
      "  instance.interceptors.response.use(",
      "    (response) => {",
      "      const name = endpointName(response.config.method ?? \"get\", `${response.config.baseURL ?? \"\"}${response.config.url ?? \"\"}`);",
      "      recordRequest(line(response.config, response.status));",
      "      return mocks().empty?.includes(name) ? { ...response, data: emptied(response.data) } : response;",
      "    },",
      "    (error) => {",
      "      if (error.config) recordRequest({ ...line(error.config, error.response?.status ?? 599), mocked: Boolean(error.rn2nativeMock) });",
      "      return Promise.reject(error);",
      "    },",
      "  );",
      "};",
    );
  if (clients.has("fetch") || clients.has("ky") || clients.has("supabase") || clients.has("urql") || clients.has("graphql-request"))
    add(
      "/** fetch (and clients built on it): installFetchProbe() once, before the app's first request. */",
      "export const installFetchProbe = () => {",
      "  const original = globalThis.fetch;",
      "  globalThis.fetch = async (input: any, init?: any) => {",
      "    const url = typeof input === \"string\" ? input : input.url;",
      "    const method = (init?.method ?? input?.method ?? \"GET\").toUpperCase();",
      "    const name = endpointName(method, url);",
      "    const m = mocks();",
      "    if (m.hold?.includes(name)) return new Promise<Response>(() => {});",
      "    let body: unknown = null;",
      "    try { body = typeof init?.body === \"string\" ? JSON.parse(init.body) : null; } catch { body = init?.body ?? null; }",
      "    if (m.fail?.includes(name)) {",
      "      recordRequest({ kind: \"http\", method, url, body, status: 599, mocked: true });",
      "      throw new TypeError(\"rn2native mock: fail\");",
      "    }",
      "    const response = await original(input, init);",
      "    recordRequest({ kind: \"http\", method, url, body, status: response.status });",
      "    if (!m.empty?.includes(name)) return response;",
      "    const data = emptied(await response.clone().json().catch(() => null));",
      "    return new Response(JSON.stringify(data), { status: response.status, headers: response.headers });",
      "  };",
      "};",
    );

  const probe = { path: ".rn2native/probe/rn/rn2native-probe.ts", content: lines.join("\n").replace(/\n{3,}/g, "\n\n") };
  return [probe, { path: ".rn2native/probe/rn/PROBE.md", content: probeGuide(analysis) }];
};

/** Where to wire the probe into the RN app, file by file. */
const probeGuide = (analysis: Analysis): string => {
  const code = analysis.stack.code;
  const steps: string[] = [];
  const where = (place: { file: string; line: number } | null | undefined) => (place ? ` (\`${place.file}:${place.line}\`)` : "");
  steps.push(
    "Copy `rn2native-probe.ts` into the RN app (for example `src/e2e/`), and import it only in the E2E build: behind a flag set from `E2E=1` (`process.env.E2E` through babel's env plugin, or `react-native-config`). Release builds must not contain it.",
  );
  if (analysis.stack.storage.value?.kind === "async-storage") steps.push("Before the app renders, `await loadProbe()`: AsyncStorage is asynchronous, and the clock and mocks must be read first.");
  steps.push("Start the app's clock at `clockStart()` when it's set: wherever the app reads the date, add the time since launch to it.");
  for (const store of code?.stores ?? []) {
    const call = { redux: `attachRedux(${store.name})`, zustand: `attachZustand({ ${store.name} })`, "mobx-state-tree": `attachTree(<the ${store.name} instance>)`, mobx: `attachMobx({ ${store.name[0].toLowerCase() + store.name.slice(1)}: <the instance> })`, jotai: `attachState("${store.name}", () => store.get(${store.name}))`, recoil: `attachState("${store.name}", () => snapshot of ${store.name})` }[store.kind];
    steps.push(`Record the ${store.kind} store \`${store.name}\`${where(store)}: \`${call}\`.`);
  }
  if (!code?.stores.length) steps.push("Record the app's state: `attachState(\"<name>\", () => <the value>)`, and call `recordState()` when it changes.");
  if (analysis.navigation?.library === "expo-router") steps.push("In the root layout (`app/_layout.tsx`): `recordRoute(usePathname())` in an effect on the pathname.");
  else steps.push(`Record the route${where(code?.navigation_root)}: \`<NavigationContainer onStateChange={recordNavigation} onReady={() => recordNavigation(navigationRef.getRootState())}>\`.`);
  for (const client of code?.clients ?? []) {
    if (client.kind === "apollo") steps.push(`Put \`probeLink\` first in the Apollo client's link chain${where(client)}: \`link: ApolloLink.from([probeLink, httpLink])\`.`);
    if (client.kind === "axios") steps.push(`Attach the axios instance${where(client)}: \`attachAxios(<the instance>)\`.`);
    if (["fetch", "ky", "supabase", "urql", "graphql-request"].includes(client.kind)) steps.push(`Call \`installFetchProbe()\` once at startup, before the first request: the app calls ${client.kind}${client.kind === "fetch" ? "" : ", which uses fetch,"} from${where(client)}.`);
  }
  return `# Wiring the parity probe into the RN app

Generated by \`rn2native init\` for this app's stack. Each step names the file the analysis found.
The probe records what rn2native compares; see rn2native's docs/parity-probe.md.

${steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}

Then build the RN app's E2E build (\`rn2native app build --platform <p> --app rn --variant e2e\`) and
check the probe with \`rn2native probe pull --device <id> --app rn\` after launching it.
`;
};

/** Every file init scaffolds for the stack. */
export const scaffoldFiles = (analysis: Analysis, endpoints: Array<{ name: string; method: string; path: string }> = []): ScaffoldFile[] =>
  [signInHook(analysis), rnStateHook(analysis), rnPersistedHook(analysis), ...rnProbe(analysis, endpoints)].filter((file): file is ScaffoldFile => file !== null);
