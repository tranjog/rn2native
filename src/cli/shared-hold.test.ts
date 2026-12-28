// node --test "src/cli/*.test.ts"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { holdMessage, isSharedCode, pendingShared } from "./shared-hold.ts";

test("shared code is outside every feature's module and the scaffold's files", () => {
  assert.equal(isSharedCode("ios/Modules/Sources/DesignSystem/AppCard.swift"), true);
  assert.equal(isSharedCode("android/designsystem/src/main/kotlin/x/AppCard.kt"), true);
  assert.equal(isSharedCode("ios/Modules/Sources/Features/Login/LoginView.swift"), false);
  assert.equal(isSharedCode("ios/Modules/Tests/Features/LoginTests/LoginTests.swift"), false);
  assert.equal(isSharedCode("android/feature/login/src/main/kotlin/x/Login.kt"), false);
  assert.equal(isSharedCode("plans/shop.cart.md"), false);
  assert.equal(isSharedCode("ios/Modules/Package.swift"), false, "the scaffold's, settled by feature sync");
});

test("a feature waits on another's unmerged shared code, not on its feature-only work or a squash-merged branch", () => {
  const root = mkdtempSync(join(tmpdir(), "hold-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: root, encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  write("README.md", "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");

  git("checkout", "-q", "-b", "feature/shop.cart");
  write("ios/Modules/Sources/DesignSystem/AppCard.swift", "card\n");
  write("ios/Modules/Sources/Features/ShopCart/Cart.swift", "cart\n");
  git("add", "-A");
  git("commit", "-q", "-m", "cart");

  git("checkout", "-q", "-b", "feature/shop.list", "main");
  write("android/feature/shop-list/src/main/kotlin/x/List.kt", "list\n");
  git("add", "-A");
  git("commit", "-q", "-m", "list");

  git("checkout", "-q", "main");
  assert.deepEqual(pendingShared(root, "shop.detail"), [{ feature: "shop.cart", files: ["ios/Modules/Sources/DesignSystem/AppCard.swift"] }]);
  assert.deepEqual(pendingShared(root, "shop.cart"), [], "its own branch never holds it");
  assert.match(holdMessage("shop.detail", pendingShared(root, "shop.detail"))[0], /^shop\.cart changes shared code .*AppCard\.swift.*merge its PR/);

  // Squash-merged: the branch's commits aren't on main, its content is.
  git("merge", "-q", "--squash", "feature/shop.cart");
  git("commit", "-q", "-m", "squash cart");
  assert.deepEqual(pendingShared(root, "shop.detail"), []);
});
