import assert from "node:assert/strict";
import { test } from "node:test";

import { LaunchUnset, launchScreen, rootTestIds, screenOfRootId } from "./launch.ts";
import { screenOf } from "./cli/entry.ts";

test("launch test IDs come from the config; none is an error that says what to do", () => {
  const launch = { "signed-in": { screen: "Home", test_id: "HomeScreen" }, "signed-out": { screen: "Welcome", test_id: "WelcomeScreen" } };
  assert.deepEqual(rootTestIds(launch), ["HomeScreen", "WelcomeScreen"]);
  assert.equal(launchScreen("signed-out", launch), "Welcome");
  assert.throws(() => rootTestIds({}), (error: Error) => error instanceof LaunchUnset && /rn2native init/.test(error.message));
});

test("a test id's screen: by the root pattern, else the known screen it starts with", () => {
  const pattern = /^([A-Za-z0-9]+)Screen$/;
  assert.equal(screenOfRootId("CartScreen", pattern), "Cart");
  assert.equal(screenOfRootId("CartScreen", null), null);
  const screens = ["Cart", "CartItem", "Home"];
  assert.equal(screenOf("CartScreen", screens, pattern), "Cart");
  assert.equal(screenOf("CartItem_Remove", screens, pattern), "CartItem", "the longest screen name that prefixes it");
  assert.equal(screenOf("Cart-checkout", screens, pattern), "Cart");
  assert.equal(screenOf("Cartography", screens, pattern), null, "a prefix of a longer word isn't the screen");
  assert.equal(screenOf("Settings_Toggle", screens, pattern), null);
});
