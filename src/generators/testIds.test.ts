import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSource } from "../analyze/ast.ts";
import { findTestIds, groupOf, testIdsJson } from "./testIds.ts";

test("a test ID's group is its first word, its member the rest", () => {
  assert.deepEqual(groupOf("login-heading"), ["Login", "Heading"]);
  assert.deepEqual(groupOf("Cart_Total_Price"), ["Cart", "TotalPrice"]);
  assert.deepEqual(groupOf("login-text-field"), ["Login", "TextField"]);
  assert.deepEqual(groupOf("submit"), ["App", "Submit"]);
  assert.deepEqual(groupOf("2fa-code"), ["Id2fa", "Code"]);
});

const found = (code: string) => {
  const out = { ids: new Set<string>(), prefixes: new Map<string, string>() };
  findTestIds({ path: "a.tsx", code, ast: parseSource(code, "a.tsx")! }, out);
  return out;
};

test("literal test IDs, either branch of a condition, props objects, and list items that end in a value", () => {
  const out = found(`
    export const A = ({ item, on }) => (
      <View testID="cart-screen" nativeID={"cart-root"}>
        <Text testID={on ? "cart-on" : \`cart-off\`} />
        <Row {...{ testID: "cart-row" }} />
        <Item testID={\`cart-item-\${item.id}\`} />
        <Item testID={\`\${item.id}-suffix\`} />
      </View>
    )`);
  assert.deepEqual([...out.ids].sort(), ["cart-off", "cart-on", "cart-root", "cart-row", "cart-screen"]);
  assert.deepEqual([...out.prefixes], [["cart-item-", "item.id"]], "a value in front has no single prefix");
});

test("test-ids.json: ids grouped without clashes, list items as patterns, a screen per route component", () => {
  const json = testIdsJson({ ids: new Set(["login-heading", "login_heading", "welcome-heading"]), prefixes: new Map([["cart-item-", "item.id"]]) }, [
    { name: "Login", component: "LoginScreen", file: "app/screens/LoginScreen.tsx", test_id: "login-heading" },
    { name: "Settings", component: "SettingsScreen", file: "app/screens/Settings.tsx", test_id: null },
    { name: "SettingsModal", component: "SettingsScreen", file: "app/screens/Settings.tsx", test_id: null },
  ]);
  assert.deepEqual(json.ids, { Login: { Heading: "login-heading", Heading2: "login_heading" }, Welcome: { Heading: "welcome-heading" } });
  assert.deepEqual(json.listItems, { Cart_Item: { contentId: "item.id", pattern: "cart-item-<contentId>" } });
  assert.deepEqual(json.screens, {
    Login: { file: "app/screens/LoginScreen.tsx", id: "login-heading", routes: ["Login"] },
    Settings: { file: "app/screens/Settings.tsx", routes: ["Settings", "SettingsModal"] },
  });
});
