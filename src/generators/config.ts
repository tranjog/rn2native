// shared/config/production.json, from app/config/config.json. Every key must be classified, so a
// new RN key can't reach the repo without a decision.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Generator, type Output, REF, json } from "./lib.ts";

const INJECTED = new Set(["adapty_sdk_key", "graphql_bearer_token"]);
const PUBLIC = new Set([
  "adapty_paywall_id",
  "database_version",
  "facebook_community",
  "flow_assets_url",
  "graphql_endpoint",
  "helpscout_id",
  "merchant_name",
  "mode",
  "privacy_policy_android",
  "privacy_policy_ios",
  "privacy_policy_url",
  "review_url_android",
  "review_url_ios",
  "shop_base_url",
  "subscription_sku_android",
  "subscription_sku_ios",
  "support_email",
  "terms_and_conditions_url",
  "terms_of_use_ios",
  "weightlifiting_manual_sku_android",
  "weightlifiting_manual_sku_ios",
]);

export const config: Generator = {
  dir: "config",
  generate: (): Output => {
    const source: Record<string, unknown> = JSON.parse(
      readFileSync(join(REF, "app/config/config.json"), "utf8"),
    );
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (PUBLIC.has(key)) values[key] = value;
      else if (!INJECTED.has(key)) throw new Error(`Unclassified config key: ${key}`);
    }
    const output = json({ format: "rn2native-config/1", injected: [...INJECTED], values });
    for (const key of INJECTED) {
      const secret = source[key];
      if (typeof secret === "string" && secret && output.includes(secret)) {
        throw new Error(`Secret value leaked into config output: ${key}`);
      }
    }
    return new Map([["production.json", output]]);
  },
};
