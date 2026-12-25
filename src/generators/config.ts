// shared/config/production.json, from the RN app's JSON config (rn_sources.config). Every key must
// be classified, so a new RN key can't reach the repo without a decision.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type Generator, type Output, REF, json } from "./lib.ts";
import { rnSources } from "./sources.ts";

export const config: Generator = {
  dir: "config",
  generate: (): Output => {
    const settings = rnSources(REF).config;
    if (!settings) return new Map([["production.json", json({ format: "rn2native-config/1", injected: [], values: {} })]]);
    const PUBLIC = new Set(settings.public);
    const INJECTED = new Set(settings.injected);
    const both = settings.public.filter((key) => INJECTED.has(key));
    if (both.length) throw new Error(`rn_sources.config lists ${both.join(", ")} as both public and injected`);
    const source: Record<string, unknown> = JSON.parse(readFileSync(join(REF, settings.file), "utf8"));
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (PUBLIC.has(key)) values[key] = value;
      else if (!INJECTED.has(key)) throw new Error(`Unclassified config key: ${key} (add it to rn_sources.config public or injected)`);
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
