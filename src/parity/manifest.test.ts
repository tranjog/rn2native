import assert from "node:assert/strict";
import { test } from "node:test";

import { accessError, placeScreen } from "./manifest.ts";

const id = (file: string, overrides?: Record<string, string>) => {
  const place = placeScreen(file, overrides);
  return `${place.area}.${place.name} ${place.dir}`;
};

test("a screen's area and name come from its folders, whatever the layout", () => {
  assert.equal(id("app/screens/cart-screens/cart-detail/cart-detail-screen.tsx"), "cart.detail app/screens/cart-screens/cart-detail/");
  assert.equal(id("src/screens/Cart/CartScreen.tsx"), "cart.index src/screens/Cart/");
  assert.equal(id("src/screens/ProductDetail.tsx"), "product.detail src/screens/ProductDetail.tsx");
  assert.equal(id("app/screens/login.tsx"), "login.index app/screens/login.tsx");
  assert.equal(id("src/features/checkout/screens/PaymentScreen.tsx"), "checkout.payment src/features/checkout/screens/PaymentScreen.tsx");
  assert.equal(id("app/(shop)/basket.tsx"), "shop.basket app/(shop)/basket.tsx");
});

test("parity.areas overrides an area by path prefix, the longest prefix winning", () => {
  const overrides = { "app/screens/assessment-screens/": "assess", "app/screens/": "misc" };
  assert.equal(id("app/screens/assessment-screens/assessment-select/x.tsx", overrides), "assess.select app/screens/assessment-screens/assessment-select/");
  assert.equal(id("app/screens/other/x.tsx", overrides), "misc.other app/screens/other/");
});

test("access: any level and boolean flags without parity.access; the project's levels and flags with it", () => {
  assert.equal(accessError("gold"), undefined);
  assert.equal(accessError({ accessLevel: "gold", premiumAccess: true }), undefined);
  assert.match(accessError({ premiumAccess: "yes" }) ?? "", /must be true or false/);
  assert.match(accessError({}) ?? "", /empty map/);
  const settings = { levels: ["free", "pro"], level_field: "plan", flags: ["extraPack"] };
  assert.equal(accessError("pro", settings), undefined);
  assert.match(accessError("gold", settings) ?? "", /one of free, pro/);
  assert.equal(accessError({ plan: "free", extraPack: true }, settings), undefined);
  assert.match(accessError({ plan: "free", otherPack: true }, settings) ?? "", /isn't an access field \(plan, extraPack\)/);
});
