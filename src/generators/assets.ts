// shared/assets/, from the RN app's media. Each file gets a stable key that is also a valid
// Android resource name. App icons and splash images belong to the native projects.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { type Generator, type Output, REF, json, trackedFiles } from "./lib.ts";
import { rnSources } from "./sources.ts";

const KINDS: Record<string, string> = {
  ".jpeg": "images",
  ".jpg": "images",
  ".mp3": "sounds",
  ".mp4": "videos",
  ".otf": "fonts",
  ".png": "images",
  ".ttf": "fonts",
};
const KEY = /^[a-z][a-z0-9_]*$/;
const RESERVED = new Set(["class", "default", "new", "package", "public", "static", "switch"]);

const slug = (text: string) =>
  text
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();

/** A file's key: its path less the first matching prefix (and less any `assets/` part), as a slug. */
export const keyFor = (source: string, stripPrefixes: string[]) => {
  const extension = extname(source);
  const prefix = stripPrefixes.find((candidate) => source.startsWith(candidate)) ?? "";
  const trimmed = source
    .slice(prefix.length, -extension.length)
    .replace(/\/assets\//g, "/");
  const key = slug(trimmed);
  if (!KEY.test(key) || RESERVED.has(key)) throw new Error(`Invalid asset key: ${key} (${source})`);
  return key;
};

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export const assets: Generator = {
  dir: "assets",
  generate: (): Output => {
    const { assets: settings } = rnSources(REF);
    const sources = trackedFiles(...settings.dirs).filter((file) => KINDS[extname(file).toLowerCase()]);
    // Native-only files: each is an asset too, and must equal the other platform's copy.
    for (const { source, same_as } of settings.native) {
      sources.push(source);
      if (same_as && sha256(readFileSync(join(REF, source))) !== sha256(readFileSync(join(REF, same_as))))
        throw new Error(`${source} and ${same_as} differ: the native apps would ship different files`);
    }

    const output: Output = new Map();
    const manifest: Record<string, unknown> = {};
    for (const source of sources.sort()) {
      const extension = extname(source).toLowerCase();
      const kind = KINDS[extension];
      const key = keyFor(source, settings.strip_prefixes);
      if (manifest[key]) throw new Error(`Duplicate asset key: ${key} (${source})`);
      const data = readFileSync(join(REF, source));
      const file = `${kind}/${key}${extension}`;
      output.set(file, data);
      manifest[key] = {
        bytes: data.length,
        ...(kind === "fonts" && { family: basename(source, extname(source)) }),
        file,
        kind,
        sha256: sha256(data),
        source,
      };
    }
    output.set("manifest.json", json({ format: "rn2native-assets/1", assets: manifest }));
    return output;
  },
};
