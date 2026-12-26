import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Stop } from "./result.ts";
import { configSecrets, envName, gradleName, injectedStatus, parseSettings, requireInjected, setSetting, xcconfigValue } from "./secrets.ts";

/** A fake checkout with the injected keys and the RN reference's config.json. */
const checkout = (rn: Record<string, string> = { payments_sdk_key: "public_live_abc", graphql_bearer_token: "Bearer x/y" }) => {
  const root = mkdtempSync(join(tmpdir(), "rn2native-secrets-"));
  mkdirSync(join(root, "shared/config"), { recursive: true });
  writeFileSync(join(root, "shared/config/production.json"), JSON.stringify({ injected: ["payments_sdk_key", "graphql_bearer_token"] }));
  mkdirSync(join(root, "reference/rn/app/config"), { recursive: true });
  writeFileSync(join(root, "reference/rn/app/config/config.json"), JSON.stringify(rn));
  mkdirSync(join(root, "android"), { recursive: true });
  mkdirSync(join(root, ".rn2native"), { recursive: true });
  writeFileSync(join(root, ".rn2native/config.json"), JSON.stringify({ secrets: { prefix: "MYAPP", rn_values: "app/config/config.json" } }));
  return { root, env: { GRADLE_USER_HOME: join(root, "gradle-home") } };
};

test("the secrets' names take the project's prefix, APP by default, and the RN values file must be named", () => {
  const { root, env } = checkout();
  writeFileSync(join(root, ".rn2native/config.json"), JSON.stringify({}));
  assert.equal(envName("payments_sdk_key", root), "APP_PAYMENTS_SDK_KEY");
  assert.equal(gradleName("payments_sdk_key", root), "app.payments_sdk_key");
  assert.deepEqual(injectedStatus("android", { root, env: { ...env, APP_PAYMENTS_SDK_KEY: "k" } }), { payments_sdk_key: true, graphql_bearer_token: false });
  assert.throws(() => configSecrets(env, root), /secrets\.rn_values/);
  writeFileSync(join(root, ".rn2native/config.json"), JSON.stringify({ secrets: { prefix: "my_app" } }));
  assert.throws(() => envName("k", root), /upper-case/);
});

test("settings files parse and update in place, keeping other lines", () => {
  assert.equal(parseSettings("// c\nMYAPP_A = 1\nMYAPP_B =\n").get("MYAPP_B"), "");
  const text = "org.gradle.jvmargs=-Xmx4g\nmyapp.payments_sdk_key=old\n";
  assert.equal(setSetting(text, "myapp.payments_sdk_key", "myapp.payments_sdk_key=new"), "org.gradle.jvmargs=-Xmx4g\nmyapp.payments_sdk_key=new\n");
  assert.equal(setSetting("a=1", "myapp.k", "myapp.k=v"), "a=1\nmyapp.k=v\n");
  assert.equal(xcconfigValue("Bearer a/b"), "Bearer a$()/b");
});

test("a build without the injected values is BLOCKED, naming the keys and never a value", () => {
  const { root, env } = checkout();
  assert.deepEqual(injectedStatus("ios", { root, env }), { payments_sdk_key: false, graphql_bearer_token: false });
  assert.throws(() => requireInjected("android", { root, env }), (e) => e instanceof Stop && e.failure.id === "config-missing" && /payments_sdk_key, graphql_bearer_token/.test(e.failure.message));
  assert.deepEqual(injectedStatus("android", { root, env: { ...env, MYAPP_PAYMENTS_SDK_KEY: "k", MYAPP_GRAPHQL_BEARER_TOKEN: "t" } }), { payments_sdk_key: true, graphql_bearer_token: true }, "environment variables count on Android");
});

test("rn2native config secrets writes the RN values to both places, idempotently, without returning them", () => {
  const { root, env } = checkout();
  mkdirSync(env.GRADLE_USER_HOME, { recursive: true });
  writeFileSync(join(env.GRADLE_USER_HOME, "gradle.properties"), "org.gradle.daemon=true\n");
  const first = configSecrets(env, root);
  assert.equal(first.status, "PASS");
  assert.ok(!JSON.stringify(first).includes("public_live_abc") && !JSON.stringify(first).includes("Bearer"), "the result holds no value");
  const again = configSecrets(env, root);
  assert.deepEqual(again.data.ios, { payments_sdk_key: true, graphql_bearer_token: true });
  const xcconfig = readFileSync(join(root, "ios/Config/Secrets.xcconfig"), "utf8");
  assert.equal(xcconfig, "MYAPP_PAYMENTS_SDK_KEY = public_live_abc\nMYAPP_GRAPHQL_BEARER_TOKEN = Bearer x$()/y\n", "the second run changed nothing");
  assert.equal(readFileSync(join(env.GRADLE_USER_HOME, "gradle.properties"), "utf8"), "org.gradle.daemon=true\nmyapp.payments_sdk_key=public_live_abc\nmyapp.graphql_bearer_token=Bearer x/y\n");
  assert.doesNotThrow(() => requireInjected("ios", { root, env }));
});

test("worktrees link the main checkout's git-ignored secrets, even before they're written", async () => {
  const { linkShared } = await import("./worktree.ts");
  const main = mkdtempSync(join(tmpdir(), "rn2native-main-"));
  const worktree = mkdtempSync(join(tmpdir(), "rn2native-wt-"));
  linkShared(main, worktree);
  linkShared(main, worktree);
  mkdirSync(join(main, "ios/Config"), { recursive: true });
  writeFileSync(join(main, "ios/Config/Secrets.xcconfig"), "MYAPP_PAYMENTS_SDK_KEY = k\n");
  assert.equal(readFileSync(join(worktree, "ios/Config/Secrets.xcconfig"), "utf8"), "MYAPP_PAYMENTS_SDK_KEY = k\n", "written later in main, seen in the worktree");
});

test("a command run inside a feature worktree links the shared files there", async () => {
  const { execFileSync } = await import("node:child_process");
  const { featureRoot } = await import("./worktree.ts");
  const { withoutRepoVars } = await import("./util.ts");
  const main = mkdtempSync(join(tmpdir(), "rn2native-main-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: withoutRepoVars(process.env) });
  git(main, "init", "-q", "-b", "main");
  git(main, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "main");
  const worktree = join(main, ".worktrees/x.y");
  git(main, "worktree", "add", "-q", "-b", "feature/x.y", worktree);
  mkdirSync(join(main, "ios/Config"), { recursive: true });
  writeFileSync(join(main, "ios/Config/Secrets.xcconfig"), "MYAPP_PAYMENTS_SDK_KEY = k\n");
  assert.equal(featureRoot("x.y", worktree), worktree);
  assert.equal(readFileSync(join(worktree, "ios/Config/Secrets.xcconfig"), "utf8"), "MYAPP_PAYMENTS_SDK_KEY = k\n");
});
