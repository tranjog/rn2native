// Syncs shared/assets into a platform's build-time resource layout. Output is not committed.
//
//   node src/generators/platform/asset-sync.ts ios <out-dir>      Assets.xcassets + Media/
//   node src/generators/platform/asset-sync.ts android <out-dir>  drawable-nodpi/, font/, raw/ (a res dir)
//   node src/generators/platform/asset-sync.ts android-content <out-dir>  content/ (an assets dir)
//
// The content export (shared/content: manifest.json + tables/, when the project has one) goes to iOS
// as Content/content_<path with _ for />, since the bundle is flat, and to Android as assets under
// content/. The RN constants (shared/constants/*.json) go the same way: Content/constants_<file> on
// iOS, assets constants/<file> on Android.
//
// iOS skips the copy when <out-dir>.stamp matches the manifest (kept outside the bundled folder); Gradle tracks Android's inputs itself.
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

import { json, ROOT } from "../lib.ts";
import type { AssetManifest } from "./shared-types.ts";

const VERSION = "3";
const [platform, outArg] = process.argv.slice(2);
if (!["ios", "android", "android-content"].includes(platform) || !outArg) {
  console.error("usage: asset-sync.ts <ios|android|android-content> <out-dir>");
  process.exit(64);
}
const out = resolve(outArg);
const CONTENT = join(ROOT, "shared/content");
const contentManifest = existsSync(join(CONTENT, "manifest.json")) ? readFileSync(join(CONTENT, "manifest.json")) : Buffer.alloc(0);
const contentFiles = contentManifest.length
  ? ["manifest.json", ...Object.values(JSON.parse(contentManifest.toString()).tables as Record<string, { file: string }>).map((t) => t.file)]
  : [];
const CONSTANTS = join(ROOT, "shared/constants");
const constantFiles = existsSync(CONSTANTS) ? readdirSync(CONSTANTS).filter((file) => file.endsWith(".json")).sort() : [];
const constantsDigest = createHash("sha256");
for (const file of constantFiles) constantsDigest.update(file).update(readFileSync(join(CONSTANTS, file)));

if (platform === "android-content") {
  rmSync(out, { recursive: true, force: true });
  for (const file of contentFiles) {
    mkdirSync(resolve(join(out, "content", file), ".."), { recursive: true });
    copyFileSync(join(CONTENT, file), join(out, "content", file), constants.COPYFILE_FICLONE);
  }
  for (const file of constantFiles) {
    mkdirSync(join(out, "constants"), { recursive: true });
    copyFileSync(join(CONSTANTS, file), join(out, "constants", file), constants.COPYFILE_FICLONE);
  }
  console.log(`asset-sync android-content: ${contentFiles.length + constantFiles.length} files → ${out}`);
  process.exit(0);
}

const manifestData = readFileSync(join(ROOT, "shared/assets/manifest.json"));
const { assets } = JSON.parse(manifestData.toString()) as AssetManifest;
const stampFile = `${out}.stamp`;
const stamp = `${VERSION} ${createHash("sha256").update(manifestData).update(contentManifest).update(constantsDigest.digest()).digest("hex")}\n`;

if (platform === "ios") {
  try {
    if (readFileSync(stampFile, "utf8") === stamp) process.exit(0);
  } catch {}
}

rmSync(out, { recursive: true, force: true });
const copy = (file: string, target: string) => {
  mkdirSync(resolve(target, ".."), { recursive: true });
  copyFileSync(join(ROOT, "shared/assets", file), target, constants.COPYFILE_FICLONE);
};

for (const [key, asset] of Object.entries(assets)) {
  const ext = extname(asset.file);
  if (platform === "android") {
    const dir = { images: "drawable-nodpi", fonts: "font", sounds: "raw", videos: "raw" }[asset.kind];
    copy(asset.file, join(out, dir, `${key}${ext}`));
  } else if (asset.kind === "images") {
    const set = join(out, "Assets.xcassets", `${key}.imageset`);
    copy(asset.file, join(set, `${key}${ext}`));
    writeFileSync(
      join(set, "Contents.json"),
      json({ images: [{ filename: `${key}${ext}`, idiom: "universal" }], info: { author: "xcode", version: 1 } }),
    );
  } else {
    copy(asset.file, join(out, "Media", `${key}${ext}`));
  }
}
if (platform === "ios") {
  mkdirSync(join(out, "Content"), { recursive: true });
  for (const file of contentFiles) copyFileSync(join(CONTENT, file), join(out, "Content", `content_${file.replaceAll("/", "_")}`), constants.COPYFILE_FICLONE);
  for (const file of constantFiles) copyFileSync(join(CONSTANTS, file), join(out, "Content", `constants_${file}`), constants.COPYFILE_FICLONE);
  writeFileSync(join(out, "Assets.xcassets/Contents.json"), json({ info: { author: "xcode", version: 1 } }));
  writeFileSync(stampFile, stamp);
}
console.log(`asset-sync ${platform}: ${Object.keys(assets).length} assets → ${out}`);
