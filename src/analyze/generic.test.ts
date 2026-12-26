// Patterns from real RN apps of many shapes: each case is a small app written to a temporary folder.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { analyze } from "./index.ts";
import { appBundleIds } from "./identity.ts";
import { readTheme } from "../generators/tokens.ts";

const RN = { dependencies: { react: "19.0.0", "react-native": "0.80.0" } };
const EXPO = { dependencies: { ...RN.dependencies, expo: "54.0.0", "expo-router": "6.0.0" }, main: "expo-router/entry" };
const NAV = { dependencies: { ...RN.dependencies, "@react-navigation/native": "7.0.0", "@react-navigation/native-stack": "7.0.0" } };

/** An app of the given files (path → text, objects as JSON) in a fresh folder. */
const app = (files: Record<string, string | object>): string => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-generic-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
};

const launch = (a: ReturnType<typeof analyze>) =>
  Object.fromEntries(Object.entries(a.navigation?.launch ?? {}).map(([session, fact]) => [session, fact?.value]));

test("an app in a subfolder of the repository (no workspaces) is found", () => {
  const root = app({
    "package.json": { name: "generator", private: true },
    "boilerplate/package.json": { name: "hello", ...RN },
    "boilerplate/app.json": { expo: { name: "Hello", ios: { bundleIdentifier: "com.hello" } } },
    "docs/package.json": { name: "docs", ...RN },
  });
  const a = analyze(root, root);
  assert.equal(a.rn_root.endsWith("boilerplate"), true);
  assert.equal(a.identity.bundle_id?.value, "com.hello");
});

test("a dynamic Expo config: a function over app.json, ids by environment, the production one taken", () => {
  const root = app({
    "package.json": { name: "tasks", ...EXPO },
    "app.json": { name: "Fallback", slug: "tasks" },
    "env.js": `const APP_ENV = process.env.APP_ENV ?? "development";
const BUNDLE_IDS = { development: "com.tasks.development", staging: "com.tasks.staging", production: "com.tasks" };
module.exports = { Env: { BUNDLE_ID: BUNDLE_IDS[APP_ENV], NAME: "Tasks" } };`,
    "app.config.ts": `import { Env } from "./env";
export default ({ config }) => ({
  ...config,
  name: Env.NAME,
  ios: { bundleIdentifier: Env.BUNDLE_ID },
  android: { package: Env.BUNDLE_ID },
});`,
    "app/_layout.tsx": "export default function Layout() { return null; }",
  });
  const a = analyze(root, root);
  assert.deepEqual([a.identity.name?.value, a.identity.bundle_id?.value, a.identity.application_id?.value], ["Tasks", "com.tasks", "com.tasks"]);
});

test("an app.json without the expo key, and app.config's expo wrapper", () => {
  const plain = app({ "package.json": { name: "a", ...EXPO }, "app.json": { name: "Plain", slug: "plain", ios: { bundleIdentifier: "com.plain" } } });
  assert.equal(analyze(plain, plain).identity.bundle_id?.value, "com.plain");
  const wrapped = app({
    "package.json": { name: "b", ...EXPO },
    "app.config.js": `module.exports = { expo: { name: "Wrapped", android: { package: "com.wrapped" } } };`,
  });
  assert.equal(analyze(wrapped, wrapped).identity.application_id?.value, "com.wrapped");
});

test("an app's extensions (com.app.share, com.app.widget) aren't other apps", () => {
  const pbx = (id: string, plist: string) => `isa = XCBuildConfiguration;\n buildSettings = {\n INFOPLIST_FILE = ${plist};\n PRODUCT_BUNDLE_IDENTIFIER = ${id};\n };\n name = Release;\n`;
  assert.deepEqual(appBundleIds(pbx("com.app", "App/Info.plist") + pbx("com.app.share", "Share/Info.plist") + pbx("com.app.widget", "Widget/Info.plist")), ["com.app"]);
});

test("Expo Router: route groups named for a session, the group layout's first screen, and a Redirect's target", () => {
  const root = app({
    "package.json": { name: "chat", ...EXPO },
    "app.json": { expo: { name: "Chat" } },
    "app/_layout.tsx": `import { Stack } from "expo-router";
export default function Root() { return <Stack />; }`,
    "app/(authenticated)/index.tsx": `export default function Home() { return <View testID="home.screen" />; }`,
    "app/(unauthenticated)/_layout.tsx": `import { Stack } from "expo-router";
const SERVER = "server";
export default function Layout() { return <Stack><Stack.Screen name={SERVER} /><Stack.Screen name="login" /></Stack>; }`,
    "app/(unauthenticated)/login.tsx": `export default function Login() { return <View testID="login.screen" />; }`,
    "app/(unauthenticated)/server.tsx": `import ServerScreen from "@screens/server";
export default function Server() { return <ServerScreen />; }`,
    "app/screens/server/index.tsx": `const Server = () => <View testID="server.screen" />;
export default Server;`,
    "tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@screens/*": ["app/screens/*"] } } }`,
  });
  assert.deepEqual(launch(analyze(root, root)), {
    "signed-in": { screen: "(authenticated)/index", test_id: "home.screen" },
    "signed-out": { screen: "(unauthenticated)/server", test_id: "server.screen" },
  });
  const redirect = app({
    "package.json": { name: "notes", ...EXPO },
    "app.json": { expo: { name: "Notes" } },
    "src/app/_layout.tsx": `export default function Root() { return <Slot />; }`,
    "src/app/login.tsx": `export default function Login() { return <View testID="login" />; }`,
    "src/app/(app)/_layout.tsx": `import { Redirect } from "expo-router";
export default function AppLayout() {
  const status = useAuth((s) => s.status);
  if (status === "signOut") return <Redirect href="/login" />;
  return <Tabs />;
}`,
    "src/app/(app)/index.tsx": `export default function Feed() { return <View testID="feed" />; }`,
  });
  assert.deepEqual(launch(analyze(redirect, redirect)), {
    "signed-in": { screen: "(app)/index", test_id: "feed" },
    "signed-out": { screen: "login", test_id: "login" },
  });
});

test("Expo Router's routes from ExpoRoot's require.context, not the app/ folder", () => {
  const root = app({
    "package.json": { name: "chat", ...EXPO, main: "index.ts" },
    "app.json": { expo: { name: "Chat" } },
    "index.ts": `import { ExpoRoot } from "expo-router";
export function App() { const ctx = require.context("./app/routes"); return <ExpoRoot context={ctx} />; }`,
    "app/routes/index.tsx": `export default function Home() { return <View testID="home" />; }`,
    "app/components/button.tsx": `export default function Button() { return null; }`,
  });
  const names = analyze(root, root).navigation?.routes.map((route) => route.name);
  assert.deepEqual(names, ["index"]);
});

test("React Navigation: a wrapped navigator creator, getComponent, a web-only root, the dominant root, and the signed-out gate", () => {
  const screens = ["Home", "Search", "Profile", "Settings"];
  const root = app({
    "package.json": { name: "social", ...NAV },
    "app.json": { name: "Social" },
    "src/Navigation.tsx": `import { createNativeStackNavigatorWithAuth } from "./view/createNativeStackNavigatorWithAuth";
const Tab = createNativeStackNavigatorWithAuth();
const Takedown = createNativeStackNavigatorWithAuth();
${screens.map((s) => `import { ${s}Screen } from "./screens/${s}";`).join("\n")}
export function TabsNavigator() {
  return <Tab.Navigator>${screens.map((s) => `<Tab.Screen name="${s}" getComponent={() => ${s}Screen} />`).join("")}</Tab.Navigator>;
}
export function TakedownNavigator() {
  return <Takedown.Navigator><Takedown.Screen name="Takendown" getComponent={() => HomeScreen} /></Takedown.Navigator>;
}
const Web = createNativeStackNavigatorWithAuth();
export function WebNavigator() {
  return <Web.Navigator>${screens.map((s) => `<Web.Screen name="Web${s}" getComponent={() => ${s}Screen} />`).join("")}<Web.Screen name="WebMore" getComponent={() => HomeScreen} /></Web.Navigator>;
}
export function RoutesContainer() { return <NavigationContainer>{takendown ? <TakedownNavigator /> : <TabsNavigator />}</NavigationContainer>; }`,
    "src/Navigation.web.tsx": `export function WebRoot() { return <WebNavigator />; }`,
    "src/view/createNativeStackNavigatorWithAuth.tsx": `export function createNativeStackNavigatorWithAuth() { return {}; }
function NativeStackNavigator() {
  const { hasSession } = useSession();
  if (!hasSession) return <LoggedOut />;
  return <NativeStackView />;
}`,
    "src/view/LoggedOut.tsx": `export function LoggedOut() { return <View testID="noSessionView" />; }`,
    ...Object.fromEntries(screens.map((s) => [`src/screens/${s}.tsx`, `export function ${s}Screen() { return <View testID="${s.toLowerCase()}Screen" />; }`])),
  });
  const a = analyze(root, root);
  // The web-only root (more screens than Tab) is left out; Tab outweighs Takedown.
  assert.match(a.navigation?.main_root ?? "", /^Tab in .*Takedown/);
  assert.ok(a.notes.some((note) => note.includes("several root navigators")));
  assert.deepEqual(launch(a), {
    "signed-in": { screen: "Home", test_id: "homeScreen" },
    "signed-out": { screen: "LoggedOut", test_id: "noSessionView" },
  });
});

test("a screen's test ID through export default, higher-order components and the root it renders", () => {
  const root = app({
    "package.json": { name: "shop", ...NAV },
    "app.json": { name: "Shop" },
    "src/App.tsx": `import Cart from "./screens/cart";
import Account from "./screens/account";
const Stack = createNativeStackNavigator();
export default function App() {
  return <NavigationContainer><Stack.Navigator><Stack.Screen name="cart" component={Cart} /><Stack.Screen name="account" component={Account} /></Stack.Navigator></NavigationContainer>;
}`,
    "src/screens/cart.tsx": `const Cart = () => (
  <View testID="cart.screen"><Button testID="cart.checkout" /></View>
);
export default withObservables(["items"], enhance)(Cart);`,
    "src/screens/account.tsx": `import AccountView from "./account_view";
export default function Account() { return <AccountView />; }`,
    "src/screens/account_view.tsx": `export default function AccountView() { return <Wrapper><Text testID="account.title" /></Wrapper>; }`,
  });
  const ids = Object.fromEntries((analyze(root, root).navigation?.routes ?? []).map((route) => [route.name, route.test_id]));
  assert.deepEqual(ids, { cart: "cart.screen", account: "account.title" });
});

test("a CommonJS colors module is the theme; a feature's color table isn't", async () => {
  const root = app({
    "package.json": { name: "tpl", ...EXPO },
    "app.json": { expo: { name: "Tpl" } },
    "src/components/ui/colors.js": `module.exports = { white: "#ffffff", black: "#000000", primary: { 100: "#FFE2CC", 500: "#FF7B1A" }, danger: { 500: "#EF4444" } };`,
    "src/features/invite/themes.ts": `export const INVITE_THEMES = { a: { bg: "#111111", fg: "#222222" }, b: { bg: "#333333", fg: "#444444" }, c: { bg: "#555555", fg: "#666666" } };`,
    "app/_layout.tsx": "export default function Layout() { return null; }",
  });
  const a = analyze(root, root);
  assert.deepEqual(a.content.theme?.value, { dir: "src/components/ui", colors: "colors", fonts: null, sizing: null });
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ rn_sources: { source_dirs: ["src", "app"], theme: a.content.theme?.value } }));
  assert.deepEqual(Object.keys(readTheme(root, config).colors).sort(), ["black", "danger500", "primary100", "primary500", "white"]);
});

test("folders that are projects of their own (a web service, a sibling package) aren't the app's sources or assets", () => {
  const root = app({
    "package.json": { name: "social", ...NAV },
    "app.json": { name: "Social" },
    "src/App.tsx": "export default function App() { return null; }",
    "assets/logo.png": "png",
    "webservice/go.mod": "module example.com/web",
    "webservice/static/logo.png": "png",
    "linkservice/package.json": { name: "link" },
    "linkservice/src/index.ts": "export const x = 1;",
  });
  const a = analyze(root, root);
  assert.deepEqual(a.content.assets?.value?.dirs, ["assets"]);
  const config = JSON.parse(JSON.stringify(a)) as { content: { strings: unknown } };
  assert.ok(!JSON.stringify(config.content).includes("linkservice"));
});

test("a config's environment table through helper functions, a reassigned let and local overrides: the production entry", () => {
  const root = app({
    "package.json": { name: "ui", ...EXPO, main: "index.ts" },
    "variants.cjs": `function build(overrides) { return { name: overrides.name, iosBundleId: overrides.ios, androidPackage: overrides.ios }; }
const CONFIGS = { dev: build({ name: "Chat (dev)", ios: "app.chat.dev" }), production: build({ name: "Chat", ios: "app.chat" }) };
function normalize(raw) { const value = String(raw ?? "").trim().toLowerCase(); return value; }
function getConfig(raw) { const id = normalize(raw) || "dev"; return CONFIGS[id]; }
module.exports = { getConfig };`,
    "app.config.js": `const { getConfig } = require("./variants.cjs");
const env = getConfig(process.env.APP_ENV);
const nameOverride = (process.env.APP_NAME || "").trim();
const base = { name: nameOverride || env.name, ios: { bundleIdentifier: env.iosBundleId }, android: { package: env.androidPackage } };
function mergeDeep(a, b) { const out = { ...a }; for (const key of Object.keys(b)) out[key] = b[key]; return out; }
let local = null;
try { local = require("./app.local.js"); } catch {}
export default { expo: local && typeof local === "object" ? mergeDeep(base, local) : base };`,
    "index.ts": `require("expo-router/entry");`,
    "app/index.tsx": "export default function Home() { return null; }",
  });
  const a = analyze(root, root);
  assert.deepEqual([a.identity.name?.value, a.identity.bundle_id?.value, a.identity.application_id?.value], ["Chat", "app.chat", "app.chat"]);
});

test("expo-router's root option, and a bare app's name and production Release configuration from Xcode", () => {
  const routed = app({
    "package.json": { name: "ui", ...EXPO },
    "app.config.js": `export default { expo: { name: "Ui", plugins: [["expo-router", { root: "./sources/app" }]] } };`,
    "sources/app/index.tsx": `export default function Home() { return <View testID="home" />; }`,
  });
  assert.deepEqual(analyze(routed, routed).navigation?.routes.map((route) => route.name), ["index"]);
  const pbx = (name: string, id: string, plist: string, product: string) =>
    `isa = XCBuildConfiguration;\n buildSettings = {\n INFOPLIST_FILE = ${plist};\n PRODUCT_BUNDLE_IDENTIFIER = ${id};\n PRODUCT_NAME = "${product}";\n };\n name = ${name};\n`;
  const bare = app({
    "package.json": { name: "new.app", ...RN },
    "ios/Ledger.xcodeproj/project.pbxproj":
      pbx("ReleaseDevelopment", "com.ledger.dev", "Ledger/Info.plist", "Ledger Dev") +
      pbx("ReleaseProduction", "com.ledger.app", "Ledger/Info.plist", "Ledger") +
      pbx("ReleaseProduction", "com.ledger.app.ShareViewController", "Share/Info.plist", "Share"),
    "ios/Ledger/Info.plist": "<plist><dict><key>CFBundleDisplayName</key>\n<string>$(PRODUCT_NAME)</string></dict></plist>",
  });
  const a = analyze(bare, bare);
  assert.deepEqual([a.identity.name?.value, a.identity.bundle_id?.value], ["Ledger", "com.ledger.app"]);
});

test("one root navigator per session: `if (authenticated) return <AuthScreens />; return <PublicScreens />`", () => {
  const root = app({
    "package.json": { name: "pay", ...NAV },
    "app.json": { name: "Pay" },
    "src/AppNavigator.tsx": `import AuthScreens from "./AuthScreens";
import PublicScreens from "./PublicScreens";
export default function AppNavigator({ authenticated }) {
  if (authenticated) {
    return <AuthScreens />;
  }
  return <PublicScreens />;
}`,
    "src/AuthScreens.tsx": `const RootStack = createRootStackNavigator();
export default function AuthScreens() { return <RootStack.Navigator><RootStack.Screen name="Home" component={Home} /><RootStack.Screen name="Settings" component={Settings} /></RootStack.Navigator>; }
function Home() { return <View testID="home" />; }
function Settings() { return null; }`,
    "src/PublicScreens.tsx": `const PublicStack = createRootStackNavigator();
export default function PublicScreens() { return <PublicStack.Navigator><PublicStack.Screen name="SignIn" component={SignIn} /></PublicStack.Navigator>; }
function SignIn() { return <View testID="signIn" />; }`,
    "tests/Nav.test.tsx": `const TestStack = createNativeStackNavigator();
export function T() { return <TestStack.Navigator><TestStack.Screen name="X" component={X} /></TestStack.Navigator>; }`,
  });
  const a = analyze(root, root);
  assert.deepEqual(launch(a), { "signed-in": { screen: "Home", test_id: "home" }, "signed-out": { screen: "SignIn", test_id: "signIn" } });
  assert.deepEqual(a.questions.map((q) => q.id).filter((id) => /navigator|gate|launch/.test(id)), []);
});
