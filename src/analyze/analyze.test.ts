import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { mergeConfig, proposedConfig } from "./config.ts";
import { appBundleIds, gradleBuildTypes, resolveSetting } from "./identity.ts";
import { analyze, dataApi } from "./index.ts";
import { inventory, looksNative } from "./libraries.ts";
import { constants, parseSource } from "./ast.ts";
import { detectStack } from "./stack.ts";
import { init } from "../cli/init.ts";

const APPS = join(import.meta.dirname, "../../test/rn-apps");
const values = (facts: Record<string, { value: unknown } | undefined>) => Object.fromEntries(Object.entries(facts).map(([key, fact]) => [key, fact?.value]));

test("a bare app: ids from the Xcode project and Gradle, its stack from its libraries", () => {
  const a = analyze(join(APPS, "bare-shop"), APPS);
  assert.equal(a.project?.kind.value, "bare");
  assert.deepEqual(values(a.identity), {
    name: "Shop App",
    ios_scheme: "ShopApp",
    bundle_id: "com.example.ShopApp",
    application_id: "com.example.ShopApp",
    android_build_types: ["debug", "release", "e2e"],
    version: "1.4.0",
  });
  assert.deepEqual(a.identity.bundle_id?.from, ["ios/ShopApp.xcodeproj/project.pbxproj"]);
  assert.deepEqual([a.stack.navigation, a.stack.state, a.stack.data, a.stack.auth], [["react-navigation"], ["redux"], ["rest"], ["firebase-auth"]]);
  assert.equal(a.stack.storage.value?.kind, "mmkv");
  assert.deepEqual(a.stack.storage.others, ["realm"]);
  assert.deepEqual(a.unmapped, ["react-native-fancy-scanner"]);
  assert.ok(a.notes.some((note) => note.startsWith("realm")), "a store rn2native can't read is noted");
  assert.deepEqual(a.questions, []);
});

test("an Expo managed app: ids from app.json, no native folders noted", () => {
  const a = analyze(join(APPS, "expo-notes"), APPS);
  assert.equal(a.project?.kind.value, "expo-managed");
  assert.deepEqual([a.identity.bundle_id?.value, a.identity.application_id?.value, a.identity.version?.value], ["dev.example.notes", "dev.example.notes", "2.0.1"]);
  assert.equal(a.identity.ios_scheme, undefined);
  assert.deepEqual(a.stack.navigation, ["expo-router"]);
  assert.deepEqual(a.stack.data, ["graphql", "query-cache"]);
  assert.equal(a.stack.storage.value?.kind, "async-storage");
  assert.ok(a.notes.some((note) => note.includes("expo prebuild")));
});

test("a monorepo: the one app workspace; what it can't find becomes questions", () => {
  const a = analyze(join(APPS, "monorepo"), APPS);
  assert.equal(a.rn_root, "monorepo/apps/mobile");
  assert.deepEqual(a.questions.map((q) => q.id), ["bundle-id", "application-id"]);
  const none = analyze(join(APPS, "monorepo/packages/ui"), APPS);
  assert.deepEqual(none.questions.map((q) => q.id), ["app-root"]);
});

test("Xcode settings resolve from their configuration; test targets are left out", () => {
  assert.equal(resolveSetting("org.x.$(PRODUCT_NAME:rfc1034identifier)", { PRODUCT_NAME: "My App" }), "org.x.My-App");
  assert.equal(resolveSetting("$(UNKNOWN).app", {}), "$(UNKNOWN).app");
  const pbx = (id: string, plist: string) => `isa = XCBuildConfiguration;\n buildSettings = {\n INFOPLIST_FILE = ${plist};\n PRODUCT_BUNDLE_IDENTIFIER = ${id};\n };\n name = Release;\n`;
  assert.deepEqual(appBundleIds(pbx("com.a.app", "A/Info.plist") + pbx("com.a.app.tests", "ATests/Info.plist")), ["com.a.app"]);
  assert.deepEqual(appBundleIds(pbx("com.a.app", "A/Info.plist") + pbx("com.a.other", "B/Info.plist")), ["com.a.app", "com.a.other"]);
});

test("Gradle build types, Groovy and Kotlin", () => {
  assert.deepEqual(gradleBuildTypes('android {\n    buildTypes {\n        create("e2e") {\n        }\n        getByName("release") {\n        }\n    }\n}'), ["debug", "release", "e2e"]);
});

test("libraries: exact rows over prefix rows; tooling ignored; unknown native packages listed", () => {
  const { libraries, unmapped } = inventory({ dependencies: { "expo-camera": "1", "expo-clipboard": "1", "lodash": "4", "@acme/react-native-thing": "1" }, devDependencies: { "@types/react": "1", eslint: "9" } });
  assert.deepEqual(libraries.map((l) => [l.package, l.category]), [["expo-camera", "camera"], ["expo-clipboard", "expo-module"]]);
  assert.deepEqual(unmapped, ["@acme/react-native-thing"]);
  assert.ok(!looksNative("react-native"));
  assert.deepEqual([dataApi([]), dataApi(["rest"]), dataApi(["graphql", "query-cache"]), dataApi(["rest", "graphql"])], ["rest", "rest", "graphql", "both"]);
});

test("the proposal never changes a key the project set; differences are reported", () => {
  const merge = mergeConfig({ app: { name: "Mine", ios: { bundle_id: "com.mine" } }, data: { api: "rest" } }, { app: { name: "Shop App", ios: { bundle_id: "com.mine", scheme: "ShopApp" } }, data: { api: "both" }, rn_checkout: "rn" });
  assert.equal(merge.config.app.name, "Mine");
  assert.equal(merge.config.app.ios.scheme, "ShopApp");
  assert.deepEqual(merge.added, ["app.ios.scheme", "rn_checkout"]);
  assert.deepEqual(merge.differs.map((d) => d.key), ["app.name", "data.api"]);
});

test("rn2native init writes the analysis and the config, and asks only what's still open", () => {
  const project = mkdtempSync(join(tmpdir(), "rn2native-init-"));
  execFileSync("git", ["init", "-q"], { cwd: project });
  cpSync(join(APPS, "bare-shop"), join(project, "rn"), { recursive: true });
  cpSync(join(APPS, "monorepo"), join(project, "mono"), { recursive: true });

  const dry = init(["--rn", join(project, "rn"), "--dry-run"], project);
  assert.deepEqual([dry.status, dry.data.written], ["PASS", []]);

  const done = init(["--rn", join(project, "rn")], project);
  assert.equal(done.status, "PASS");
  const config = JSON.parse(readFileSync(join(project, ".rn2native/config.json"), "utf8"));
  assert.deepEqual(config.app, {
    name: "Shop App",
    ios: { bundle_id: "com.example.ShopApp", project: "ios/ShopApp.xcodeproj", scheme: "ShopApp" },
    android: { application_id: "com.example.ShopApp", namespace: "com.example.shopapp" },
  });
  assert.deepEqual([config.rn_checkout, config.rn_ios_scheme, config.rn_storage.kind, config.data.api, config.rn_sources.source_dirs], ["rn", "ShopApp", "mmkv", "rest", ["src"]]);
  assert.equal(JSON.parse(readFileSync(join(project, ".rn2native/analysis.json"), "utf8")).schema, "rn2native-analysis/1");

  // The monorepo's app has no ids: BLOCKED until the config holds them.
  mkdirSync(join(project, "other/.rn2native"), { recursive: true });
  const asked = init(["--rn", join(project, "mono")], join(project, "other"));
  assert.deepEqual([asked.status, asked.failures.map((f: { id: string }) => f.id)], ["BLOCKED", ["bundle-id", "application-id"]]);
  const answered = JSON.parse(readFileSync(join(project, "other/.rn2native/config.json"), "utf8"));
  answered.app.ios.bundle_id = "com.example.mobile";
  answered.app.android = { application_id: "com.example.mobile", namespace: "com.example.mobile" };
  writeFileSync(join(project, "other/.rn2native/config.json"), JSON.stringify(answered));
  assert.equal(init(["--rn", join(project, "mono")], join(project, "other")).status, "PASS");
});

test("React Navigation in JSX: launch screens per session, through nested navigators; route names from constants", () => {
  const n = analyze(join(APPS, "bare-shop"), APPS).navigation!;
  assert.equal(n.library, "react-navigation");
  assert.deepEqual(n.routes.map((r) => [r.name, r.navigator, r.session, r.child, r.test_id]), [
    ["Cart", "Tabs", null, null, "CartScreen"],
    ["Home", "Tabs", null, null, "HomeScreen"],
    ["Main", "Stack", "signed-in", "Tabs", null],
    ["Welcome", "Stack", "signed-out", null, "WelcomeScreen"],
    ["SignIn", "Stack", "signed-out", null, "SignInScreen"],
  ]);
  assert.deepEqual(n.launch["signed-in"]?.value, { screen: "Home", test_id: "HomeScreen" }, "the tabs' initialRouteName, not their first screen");
  assert.deepEqual(n.launch["signed-out"]?.value, { screen: "Welcome", test_id: "WelcomeScreen" }, "a testID held in a constant");
  assert.equal(n.screen_test_id?.value, "^([A-Za-z0-9]+)Screen$");
});

test("Expo Router: file routes, Stack.Protected guards, the index route", () => {
  const n = analyze(join(APPS, "expo-notes"), APPS).navigation!;
  assert.deepEqual(n.routes.map((r) => [r.name, r.session, r.test_id]), [
    ["(app)/[id]", "signed-in", "note-screen"],
    ["(app)/index", "signed-in", "notes-screen"],
    ["sign-in", "signed-out", "sign-in-screen"],
  ]);
  assert.deepEqual([n.launch["signed-in"]?.value.screen, n.launch["signed-out"]?.value.screen], ["(app)/index", "sign-in"]);
});

test("React Navigation's static config: groups with `if`", () => {
  const n = analyze(join(APPS, "monorepo"), APPS).navigation!;
  assert.deepEqual(n.routes.map((r) => [r.name, r.session, r.test_id]), [["Feed", "signed-in", "feed_root"], ["Login", "signed-out", "login_root"]]);
  assert.equal(n.screen_test_id?.value, "^([A-Za-z0-9]+)_root$");
});

test("conditions are read for the session they stand for", async () => {
  const { conditionSession, parseSource } = await import("./navigation.ts");
  const session = (expression: string) => {
    const code = `x = ${expression};`;
    const ast = parseSource(code, "a.ts") as any;
    return conditionSession(ast.program.body[0].expression.right, code);
  };
  assert.deepEqual(
    ["isSignedIn", "!isSignedIn", "user", "state.auth.token !== null", "token == null", "isGuest", "!isLoggedOut", "loading"].map(session),
    ["signed-in", "signed-out", "signed-in", "signed-in", "signed-out", "signed-out", "signed-in", null],
  );
});

test("init writes the launch screens and the test ID pattern", () => {
  const project = mkdtempSync(join(tmpdir(), "rn2native-init-nav-"));
  execFileSync("git", ["init", "-q"], { cwd: project });
  cpSync(join(APPS, "bare-shop"), join(project, "rn"), { recursive: true });
  init(["--rn", join(project, "rn")], project);
  const config = JSON.parse(readFileSync(join(project, ".rn2native/config.json"), "utf8"));
  assert.deepEqual(config.launch, { "signed-in": { screen: "Home", test_id: "HomeScreen" }, "signed-out": { screen: "Welcome", test_id: "WelcomeScreen" } });
  assert.equal(config.screen_test_id, "^([A-Za-z0-9]+)Screen$");
});

test("a splash screen that sends signed-in users on: they land where it navigates, others stay", () => {
  const a = analyze(join(APPS, "splash-app"), APPS);
  const n = a.navigation!;
  assert.deepEqual(n.launch["signed-in"]?.value, { screen: "Feed", test_id: "feed.screen" }, "into the nested tabs' first screen");
  assert.deepEqual(n.launch["signed-out"]?.value, { screen: "Splash", test_id: "splash.screen" }, "the button's navigate waits for the user");
  assert.equal(n.screen_test_id?.value, "^([A-Za-z0-9]+)\\.screen$");
  assert.deepEqual(a.questions.map((q) => q.id), ["bundle-id", "application-id"]);
});

const strip = <T extends { file?: string; line?: number }>(items: T[]) => items.map(({ file: _f, line: _l, ...rest }) => rest);

test("the stack in the code: a Redux store, an axios client, REST endpoints, a REST sign-in, session keys in MMKV", () => {
  const code = analyze(join(APPS, "bare-shop"), APPS).stack.code!;
  assert.deepEqual(strip(code.stores), [{ kind: "redux", name: "store" }]);
  assert.deepEqual(strip(code.clients), [{ kind: "axios", base_url: "Config.API_URL" }, { kind: "fetch", base_url: null }]);
  assert.ok(!code.endpoints.some((e) => e.path === "/schema"), "bin/ holds build scripts, not app code");
  assert.deepEqual(code.endpoints.map((e) => `${e.method} ${e.path}`), ["POST /auth/login", "GET /v1/products", "GET /v1/products/:id", "POST /v1/carts/current/items", "GET /v1/categories"]);
  assert.deepEqual([code.sign_in?.kind, code.sign_in?.call, code.sign_in?.variables, code.sign_in?.seedable], ["rest", "POST /auth/login", ["email", "password"], true]);
  assert.deepEqual(strip(code.session_keys), [{ key: "auth_token", store: "kv" }, { key: "refresh_token", store: "kv" }], "an instance made in another file; a key from a constant; not last_screen");
  assert.deepEqual(code.navigation_state_keys.map((k) => k.key), ["NAVIGATION_STATE_V1"], "React Navigation's persistence recipe; not last_screen");
});

test("the stack in the code: Zustand stores, Apollo, gql operations, a GraphQL sign-in, a key in secure storage", () => {
  const a = analyze(join(APPS, "expo-notes"), APPS);
  const code = a.stack.code!;
  assert.deepEqual(code.stores.map((s) => s.name), ["useNotes", "useSettings"]);
  assert.deepEqual(strip(code.clients), [{ kind: "apollo", base_url: "https://api.example.dev/graphql" }]);
  assert.deepEqual(code.operations.map((o) => [o.name, o.type, o.variables]), [["SignIn", "mutation", ["email", "password"]], ["Notes", "query", ["first"]]]);
  assert.deepEqual([code.sign_in?.kind, code.sign_in?.call], ["graphql", "SignIn"]);
  assert.deepEqual(code.session_keys.map((k) => [k.key, k.store]), [["session_token", "kv"], ["refresh_token", "secure"]]);
  assert.ok(a.notes.some((note) => note.includes("secure storage")));
});

test("an auth SDK that keeps its own session is noted: flows sign in through the app's screens", () => {
  const a = analyze(join(APPS, "splash-app"), APPS);
  assert.deepEqual([a.stack.code?.sign_in?.kind, a.stack.code?.sign_in?.seedable], ["firebase", false]);
  assert.ok(a.notes.some((note) => note.includes("firebase") && note.includes("sign-in screens")));
});

test("REST paths and endpoint names", async () => {
  const { endpointName, pathOf, singular } = await import("./stack.ts");
  const { parseSource } = await import("./ast.ts");
  const expr = (source: string) => (parseSource(`x = ${source};`, "a.ts") as any).program.body[0].expression.right;
  assert.equal(pathOf(expr("`${API}/users/${id}/posts?limit=2`"), new Map()), "/users/:id/posts");
  assert.equal(pathOf(expr('"https://api.example.com/v2/items/"'), new Map()), "/v2/items");
  assert.equal(pathOf(expr('"items"'), new Map()), null);
  assert.equal(pathOf(expr('"api.json?feed=1"'), new Map()), "/api.json", "relative to the base URL");
  assert.equal(pathOf(expr("`users/${id}`"), new Map()), "/users/:id");
  assert.deepEqual(
    [["GET", "/v1/products"], ["GET", "/v1/products/:id"], ["POST", "/auth/login"], ["GET", "/users/:id/posts"], ["DELETE", "/categories/:id"], ["POST", "/token/refresh"]].map(([m, p]) => endpointName(m, p)),
    ["GetProducts", "GetProduct", "AuthLogin", "GetUserPosts", "DeleteCategory", "TokenRefresh"],
  );
  assert.deepEqual(["addresses", "boxes", "status", "categories"].map(singular), ["address", "box", "status", "category"]);
});

test("init keeps session keys from the device and names the REST endpoints", () => {
  const project = mkdtempSync(join(tmpdir(), "rn2native-init-stack-"));
  execFileSync("git", ["init", "-q"], { cwd: project });
  cpSync(join(APPS, "bare-shop"), join(project, "rn"), { recursive: true });
  const out = init(["--rn", join(project, "rn")], project);
  const config = JSON.parse(readFileSync(join(project, ".rn2native/config.json"), "utf8"));
  assert.deepEqual(config.parity.fixtures.keep_from_device, { auth_token: "<redacted-auth_token>", refresh_token: "<redacted-refresh_token>" });
  const endpoints = JSON.parse(readFileSync(join(project, "shared/api/endpoints.json"), "utf8")).endpoints;
  assert.deepEqual(endpoints.map((e: { name: string }) => e.name), ["AuthLogin", "GetProducts", "GetProduct", "CreateCartCurrentItems", "GetCategories"]);
  assert.ok((out.data.written as string[]).includes("shared/api/endpoints.json"));
  // A list the project already has is left alone.
  writeFileSync(join(project, "shared/api/endpoints.json"), '{"endpoints":[]}');
  init(["--rn", join(project, "rn")], project);
  assert.equal(readFileSync(join(project, "shared/api/endpoints.json"), "utf8"), '{"endpoints":[]}');
});

test("a storage wrapper's calls are store writes: save(key, value) around AsyncStorage.setItem", () => {
  const code = analyze(join(APPS, "splash-app"), APPS).stack.code!;
  assert.deepEqual(code.session_keys.map((k) => [k.key, k.store]), [["jwt", "kv"]], "not the theme");
});

// --- scaffolding ---

const initInto = (app: string) => {
  const project = mkdtempSync(join(tmpdir(), `rn2native-scaffold-${app}-`));
  execFileSync("git", ["init", "-q"], { cwd: project });
  cpSync(join(APPS, app), join(project, "rn"), { recursive: true });
  return { project, out: init(["--rn", join(project, "rn")], project) };
};

/** Runs a hook with `input`, asynchronously, so a test server in this process can answer it. */
const runHookAsync = async (path: string, input: unknown, env: Record<string, string> = {}): Promise<any> => {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(path, [], { env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", () => resolve(JSON.parse(out)));
    child.stdin.end(JSON.stringify(input));
  });
};

/** A local server answering every request with `answer(path, body)`. */
const server = async (answer: (path: string, body: any) => { status: number; body: unknown }) => {
  const { createServer } = await import("node:http");
  const seen: Array<{ path: string; body: any }> = [];
  const http = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk)).on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ path: req.url ?? "", body });
      const reply = answer(req.url ?? "", body);
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => http.close() };
};

const ACCOUNT = { account: { MAESTRO_TEST_EMAIL: "test@example.com", MAESTRO_TEST_PASSWORD: "pw-123" }, device: { id: "x", platform: "android" } };

test("the REST sign-in hook posts the app's login and seeds the session keys it writes", async () => {
  const { project, out } = initInto("bare-shop");
  assert.ok((out.data.notes as string[]).some((note) => note.includes("RN2NATIVE_API_URL")), "the base URL is read at run time");
  const api = await server((path, body) =>
    path === "/auth/login" && body.password === "pw-123" ? { status: 200, body: { token: "tok-1", refreshToken: "ref-1", user: { id: 7 } } } : { status: 401, body: {} },
  );
  try {
    const hook = join(project, ".rn2native/hooks/sign-in");
    const ok = await runHookAsync(hook, ACCOUNT, { RN2NATIVE_API_URL: api.url });
    assert.deepEqual(api.seen[0], { path: "/auth/login", body: { email: "test@example.com", password: "pw-123" } });
    assert.deepEqual(ok.seed, { schema: "rn2native-storage/1", kind: "mmkv", stores: { "mmkv.default": { auth_token: { type: "string", value: "tok-1" }, refresh_token: { type: "string", value: "ref-1" } } } });
    assert.deepEqual(ok.secrets, ["tok-1", "ref-1"]);
    const refused = await runHookAsync(hook, { ...ACCOUNT, account: { ...ACCOUNT.account, MAESTRO_TEST_PASSWORD: "wrong" } }, { RN2NATIVE_API_URL: api.url });
    assert.equal(refused.failure.status, "FAIL");
    const unreachable = await runHookAsync(hook, ACCOUNT, { RN2NATIVE_API_URL: "http://127.0.0.1:9" });
    assert.equal(unreachable.failure.status, "INFRA");
  } finally {
    api.close();
  }
});

test("the GraphQL sign-in hook sends the app's own mutation document", async () => {
  const { project } = initInto("expo-notes");
  const api = await server((_path, body) => ({ status: 200, body: { data: { signIn: { token: "tok-2", refresh: "r" } } } }));
  try {
    const result = await runHookAsync(join(project, ".rn2native/hooks/sign-in"), ACCOUNT, { RN2NATIVE_API_URL: api.url });
    assert.equal(api.seen[0].body.operationName, "SignIn");
    assert.match(api.seen[0].body.query, /^mutation SignIn\(\$email: String!, \$password: String!\) \{[\s\S]*\}$/);
    assert.deepEqual(api.seen[0].body.variables, { email: "test@example.com", password: "pw-123" });
    assert.deepEqual(result.seed.stores, { default: { session_token: { type: "string", value: "tok-2" } } }, "AsyncStorage's default store; the secure-storage key left out");
  } finally {
    api.close();
  }
});

test("no sign-in hook for an auth SDK rn2native can't seed; the state hooks and the probe still come", () => {
  const { project, out } = initInto("splash-app");
  const written = (out.data.scaffold as { written: string[] }).written;
  assert.ok(!written.includes(".rn2native/hooks/sign-in"));
  assert.ok(written.includes(".rn2native/hooks/rn-state") && written.includes(".rn2native/probe/rn/rn2native-probe.ts"));
  void project;
});

test("a sign-in with no server: the token a login screen makes up, through an MMKV hook's setter in a context", () => {
  const code = analyze(join(APPS, "demo-auth"), APPS).stack.code!;
  assert.deepEqual(code.session_keys.map((k) => [k.key, k.store]), [["Session.token", "kv"], ["Session.email", "kv"]], "not the theme");
  assert.deepEqual([code.sign_in?.kind, code.sign_in?.call, code.sign_in?.seedable], ["local", "setSessionToken", true]);
  assert.match(code.sign_in!.file, /Login\.tsx$/);
  // The sign-in hook stores what the app's login stores.
  const { project } = initInto("demo-auth");
  const out = JSON.parse(execFileSync(join(project, ".rn2native/hooks/sign-in"), { input: JSON.stringify({ account: { MAESTRO_TEST_EMAIL: "test@example.com", MAESTRO_TEST_PASSWORD: "pw" } }), encoding: "utf8" }));
  assert.deepEqual(out.seed.stores, { "mmkv.default": { "Session.token": { type: "string", value: "rn2native-test-session" }, "Session.email": { type: "string", value: "test@example.com" } } });
  assert.deepEqual(out.secrets, []);
});

test("a token stored after a server answers isn't a local sign-in", () => {
  const code = analyze(join(APPS, "bare-shop"), APPS).stack.code!;
  assert.equal(code.sign_in?.kind, "rest", "the write follows an await");
});

test("the state hooks drop what changes from run to run", () => {
  const { project } = initInto("bare-shop");
  const run = (hook: string, input: unknown) => JSON.parse(execFileSync(join(project, ".rn2native/hooks", hook), { input: JSON.stringify(input), encoding: "utf8" }));
  const state = { route: { current: "Cart", path: ["Main", "Cart"] }, stores: { redux: { cart: { items: ["b", "a"], updatedAt: 9 }, auth: { token: "t", plan: "pro" } } } };
  assert.deepEqual(run("rn-state", { state }), { schema: "rn2native-parity-state/1", route: "Cart", redux: { auth: { plan: "pro" }, cart: { items: ["a", "b"] } } });
  const dump = {
    stores: {
      "mmkv.default": {
        auth_token: { type: "string", value: "t" },
        cart: { type: "string", value: '{"items":[{"id":3,"sku":"x"}],"savedAt":"2026"}' },
        theme: { type: "string", value: "dark" },
        NAVIGATION_STATE_V1: { type: "string", value: '{"index":1,"routes":[{"name":"Home"},{"name":"Cart"}]}' },
      },
    },
  };
  assert.deepEqual(run("rn-persisted", { dump }), { schema: "rn2native-parity-persisted/1", "mmkv.default": { cart: { items: [{ sku: "x" }] }, theme: "dark" } }, "the session and the saved navigation state left out");
});

test("the RN probe parses and holds what the stack needs; PROBE.md names the files", async () => {
  const { parseSource } = await import("./ast.ts");
  const cases: Array<[string, string[], string[]]> = [
    ["bare-shop", ["attachRedux", "attachAxios", "installFetchProbe", "recordNavigation", "new MMKV"], ["attachZustand", "probeLink", "AsyncStorage"]],
    ["expo-notes", ["attachZustand", "probeLink", "recordRoute", "AsyncStorage", "loadProbe"], ["attachRedux", "attachAxios", "recordNavigation"]],
  ];
  for (const [app, has, lacks] of cases) {
    const { project } = initInto(app);
    const probe = readFileSync(join(project, ".rn2native/probe/rn/rn2native-probe.ts"), "utf8");
    const ast = parseSource(probe, "probe.ts") as any;
    assert.equal(ast.errors?.length ?? 0, 0, `${app}: ${ast.errors?.[0]?.message}`);
    for (const text of has) assert.ok(probe.includes(text), `${app} has ${text}`);
    for (const text of lacks) assert.ok(!probe.includes(text), `${app} lacks ${text}`);
    const guide = readFileSync(join(project, ".rn2native/probe/rn/PROBE.md"), "utf8");
    assert.ok(app === "bare-shop" ? guide.includes("`src/store/index.ts:6`") && guide.includes("`src/api/client.ts:4`") : guide.includes("usePathname"));
  }
});

test("init never replaces a hook the project has", () => {
  const { project } = initInto("bare-shop");
  writeFileSync(join(project, ".rn2native/hooks/sign-in"), "#!/bin/sh\necho mine\n");
  const again = init(["--rn", join(project, "rn")], project);
  assert.equal(readFileSync(join(project, ".rn2native/hooks/sign-in"), "utf8"), "#!/bin/sh\necho mine\n");
  assert.ok((again.data.scaffold as { kept: string[] }).kept.includes(".rn2native/hooks/sign-in"));
});

// --- content ---

test("the theme is found by what it holds: colors nested in a theme object, spacing by arithmetic, fonts per platform", () => {
  const a = analyze(join(APPS, "bare-shop"), APPS);
  assert.deepEqual(a.content?.theme?.value, { dir: "src/theme", colors: "theme.colors", fonts: "theme.fonts", sizing: "theme.spacing" });
  assert.deepEqual(a.content?.strings_exclude?.value, ["src/constants/testIds.ts", "src/theme/"], "the theme's folder, and a module of test IDs");
  assert.deepEqual(a.content?.config?.value, { file: "src/config/settings.json", public: ["api_url", "support_email"], injected: ["sentry_dsn", "maps_api_key"] });
  assert.deepEqual(a.content?.assets?.value, { dirs: ["assets", "src"], strip_prefixes: ["src/components/", "assets/images/", "assets/fonts/", "assets/", "src/"] });
});

test("an Expo template's Colors with no fonts or sizing; copy in i18next locale files is noted", () => {
  const a = analyze(join(APPS, "expo-notes"), APPS);
  assert.deepEqual(a.content?.theme?.value, { dir: "constants", colors: "Colors", fonts: null, sizing: null });
  assert.deepEqual(a.content?.i18n?.value, { library: "i18next", files: ["locales/de.json", "locales/en.json"] });
  assert.ok(a.notes.some((note) => note.includes("i18next locale files")));
});

test("the token generator reads the theme statically: nested names, spreads, arithmetic, Platform.select, text styles", async () => {
  const { readTheme } = await import("../generators/tokens.ts");
  const project = mkdtempSync(join(tmpdir(), "rn2native-theme-"));
  mkdirSync(join(project, ".rn2native"));
  const config = join(project, ".rn2native/config.json");
  writeFileSync(config, JSON.stringify({ rn_sources: { source_dirs: ["src"], theme: { dir: "src/theme", colors: "theme.colors", fonts: "theme.fonts", sizing: "theme.spacing" } } }));
  const theme = readTheme(join(APPS, "bare-shop"), config);
  assert.deepEqual(Object.keys(theme.colors), ["primary500", "primary700", "background", "text", "danger", "border"]);
  assert.deepEqual(theme.colors.background, { source: "#fff", r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(theme.colors.text, { source: "rgba(17, 17, 17, 0.9)", r: 17, g: 17, b: 17, a: 0.9 });
  assert.deepEqual(theme.fonts, { body: "Inter-Regular", heading: "Inter-Bold" }, "Android's branch: the font's file name");
  assert.deepEqual(theme.sizing, { xs: 4, sm: 8, md: 16, lg: 24 });
  writeFileSync(config, JSON.stringify({ rn_sources: { source_dirs: ["constants"], theme: { dir: "constants", colors: "Colors", fonts: null, sizing: null } } }));
  const expo = readTheme(join(APPS, "expo-notes"), config);
  assert.equal(Object.keys(expo.colors).length, 8);
  assert.deepEqual([expo.fonts, expo.sizing], [{}, {}]);
});

test("init proposes rn_sources from the content it found", () => {
  const { project } = initInto("bare-shop");
  const sources = JSON.parse(readFileSync(join(project, ".rn2native/config.json"), "utf8")).rn_sources;
  assert.deepEqual(Object.keys(sources).sort(), ["assets", "config", "source_dirs", "strings", "theme"]);
  assert.equal(sources.theme.colors, "theme.colors");
});

test("a session status compared with a string names the session", async () => {
  const { conditionSession, parseSource } = await import("./navigation.ts");
  const read = (source: string) => {
    const ast = parseSource(`x = ${source};`, "a.ts") as any;
    return conditionSession(ast.program.body[0].expression.right, `x = ${source};`);
  };
  assert.equal(read("status === 'signOut'"), "signed-out");
  assert.equal(read("status !== 'signOut'"), "signed-in");
  assert.equal(read("authState === 'authenticated'"), "signed-in");
  assert.equal(read("theme === 'dark'"), null);
});

test("an apisauce client kept on a class (`this.api = create(…)`) is an axios client, and its calls are endpoints", () => {
  const code = `import { create } from "apisauce"
const API_URL = "https://api.example.dev"
export class Api {
  constructor() {
    this.apisauce = create({ baseURL: API_URL, timeout: 10000 })
  }
  async getEpisodes() {
    return this.apisauce.get("/v1/episodes")
  }
  async getFeed() {
    return this.apisauce.get(\`api.json?rss_url=\${encodeURIComponent(FEED)}\`)
  }
}`;
  const file = { path: "app/services/api/index.ts", code, ast: parseSource(code, "app/services/api/index.ts")! };
  const facts = detectStack([file], constants([file]));
  assert.deepEqual(strip(facts.clients), [{ kind: "axios", base_url: "https://api.example.dev" }]);
  assert.deepEqual(facts.endpoints.map((e) => `${e.method} ${e.path}`), ["GET /v1/episodes", "GET /api.json"], "a path relative to the base URL counts");
});
