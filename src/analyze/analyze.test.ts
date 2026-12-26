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
  assert.deepEqual(code.endpoints.map((e) => `${e.method} ${e.path}`), ["POST /auth/login", "GET /v1/products", "GET /v1/products/:id", "POST /v1/carts/current/items", "GET /v1/categories"]);
  assert.deepEqual([code.sign_in?.kind, code.sign_in?.call, code.sign_in?.variables, code.sign_in?.seedable], ["rest", "POST /auth/login", ["email", "password"], true]);
  assert.deepEqual(strip(code.session_keys), [{ key: "auth_token", store: "kv" }, { key: "refresh_token", store: "kv" }], "an instance made in another file; a key from a constant; not last_screen");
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
