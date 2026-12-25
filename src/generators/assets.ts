// shared/assets/, from the RN app's media. Each file gets a stable key that is also a valid
// Android resource name. App icons and splash images belong to the native projects.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { type Generator, type Output, REF, json, trackedFiles } from "./lib.ts";

const KINDS: Record<string, string> = {
  ".jpeg": "images",
  ".jpg": "images",
  ".mp3": "sounds",
  ".mp4": "videos",
  ".otf": "fonts",
  ".png": "images",
  ".ttf": "fonts",
};
const SOUND_SOURCE = "ios/SonnyWebster/beep.mp3";
const SOUND_COPY = "android/app/src/main/res/raw/beep.mp3";
const KEY = /^[a-z][a-z0-9_]*$/;
const RESERVED = new Set(["class", "default", "new", "package", "public", "static", "switch"]);

const slug = (text: string) =>
  text
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();

const keyFor = (source: string) => {
  const extension = extname(source);
  const trimmed = source
    .slice(0, -extension.length)
    .replace(/^app\/components\//, "")
    .replace(/^assets\/(fonts|images)\//, "")
    .replace(/^ios\/SonnyWebster\//, "")
    .replace(/\/assets\//g, "/");
  const key = slug(trimmed);
  if (!KEY.test(key) || RESERVED.has(key)) throw new Error(`Invalid asset key: ${key} (${source})`);
  return key;
};

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export const assets: Generator = {
  dir: "assets",
  generate: (): Output => {
    const sources = trackedFiles("app", "assets").filter(
      (file) => KINDS[extname(file).toLowerCase()],
    );
    sources.push(SOUND_SOURCE);
    const sound = readFileSync(join(REF, SOUND_SOURCE));
    if (sha256(sound) !== sha256(readFileSync(join(REF, SOUND_COPY)))) {
      throw new Error("The iOS and Android beep files differ");
    }

    const output: Output = new Map();
    const manifest: Record<string, unknown> = {};
    for (const source of sources.sort()) {
      const extension = extname(source).toLowerCase();
      const kind = KINDS[extension];
      const key = keyFor(source);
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
