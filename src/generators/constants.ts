// shared/constants/, from RN modules that keep data in code (rn_sources.constants): each entry's
// `module` export `export`, as JSON in shared/constants/<out>. The native apps bundle these files
// (asset-sync) and decode them into their own types; rn2native doesn't guess the shape.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { type Generator, type Output, REF, json } from "./lib.ts";
import { rnSources } from "./sources.ts";

const OUT = /^[a-z0-9][a-z0-9_-]*\.json$/;

export const constants: Generator = {
  dir: "constants",
  generate: async (): Promise<Output> => {
    const output: Output = new Map();
    for (const entry of rnSources(REF).constants) {
      if (!OUT.test(entry.out)) throw new Error(`rn_sources.constants: out "${entry.out}" must be a lower-case name ending in .json`);
      if (output.has(entry.out)) throw new Error(`rn_sources.constants: ${entry.out} is written twice`);
      const module = (await import(pathToFileURL(join(REF, entry.module)).href)) as Record<string, unknown>;
      if (!(entry.export in module)) throw new Error(`rn_sources.constants: ${entry.module} doesn't export "${entry.export}"`);
      output.set(entry.out, json({ format: "rn2native-constant/1", source: `${entry.module}#${entry.export}`, value: module[entry.export] }));
    }
    return output;
  },
};
