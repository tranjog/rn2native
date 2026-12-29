// The screen at a capture point, for the visual gate (tooling-contract.md §5): `screen.png`, and
// `mask.json` with the boxes of every on-screen element whose text holds an account secret (the
// test account's email in a login field), which `rn2native visual` blacks out before any model sees the
// frame (AGENTS.md: never send a real account to a model). The hierarchy itself is never kept: it
// holds that text. On Android the hierarchy comes from uiautomator through adb (~4 s), on iOS from
// idb's accessibility tree (`idb ui describe-all`, under 1 s), not `maestro hierarchy` (~15 s, a JVM
// start and the driver's), which stays the fallback when the fast read fails or comes back empty.

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { accountSecrets } from "../cli/account.ts";
import { adb, platformOf, screenshot, toolId } from "../cli/device.ts";
import { Stop } from "../cli/result.ts";
import { withScratchTmp } from "../cli/maestro.ts";
import { run } from "../cli/util.ts";

export type Mask = {
  /** The hierarchy's coordinate space (points on iOS, pixels on Android): the screen's size. */
  root: [number, number];
  /** Boxes to black out, `[x1, y1, x2, y2]` in that space. */
  boxes: Array<[number, number, number, number]>;
  /** False when the hierarchy couldn't be read: the frame can't be cleared for a model. */
  hierarchy: boolean;
};

const BOUNDS = /bounds=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/;

/**
 * The boxes of elements whose attributes hold any of `secrets`, from `maestro hierarchy --compact`'s
 * CSV. The screen's size is the shallowest element with an area (the window): offscreen elements
 * reach past it, so the largest bounds aren't the screen.
 */
export const secretBoxes = (csv: string, secrets: string[]): Pick<Mask, "root" | "boxes"> => {
  const rows = csv.split("\n").slice(1).filter(Boolean);
  let root: [number, number] = [0, 0];
  let rootDepth = Infinity;
  const boxes: Mask["boxes"] = [];
  const needles = secrets.map((s) => s.toLowerCase());
  for (const row of rows) {
    const bounds = row.match(BOUNDS);
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
    const depth = Number(row.split(",")[1]);
    if (x2 > x1 && y2 > y1 && depth < rootDepth) {
      root = [x2, y2];
      rootDepth = depth;
    }
    const text = row.toLowerCase();
    if (needles.some((needle) => text.includes(needle))) boxes.push([x1, y1, x2, y2]);
  }
  return { root, boxes };
};

const XML_NODE = /<node\b([^>]*?)\/?>/g;
const XML_ATTR = /([\w-]+)="([^"]*)"/g;
const XML_BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;
const unescapeXml = (text: string) =>
  text.replace(/&(lt|gt|quot|apos|amp|#\d+);/g, (_, e: string) => (e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : e === "amp" ? "&" : String.fromCodePoint(Number(e.slice(1)))));

/**
 * As secretBoxes, from `uiautomator dump`'s XML (Android): the first node with an area is the
 * window, so its bounds are the screen; every node an attribute of which holds a secret is boxed.
 * Null when the XML holds no node (a dump that failed to read the screen).
 */
export const secretBoxesXml = (xml: string, secrets: string[]): Pick<Mask, "root" | "boxes"> | null => {
  const needles = secrets.map((s) => s.toLowerCase());
  let root: [number, number] | null = null;
  const boxes: Mask["boxes"] = [];
  for (const node of xml.matchAll(XML_NODE)) {
    const attrs = Object.fromEntries([...node[1].matchAll(XML_ATTR)].map((a) => [a[1], unescapeXml(a[2])]));
    const bounds = attrs.bounds?.match(XML_BOUNDS);
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
    if (!root && x2 > x1 && y2 > y1) root = [x2, y2];
    const text = Object.entries(attrs)
      .filter(([name]) => name !== "bounds")
      .map(([, value]) => value)
      .join(" ")
      .toLowerCase();
    if (needles.some((needle) => text.includes(needle))) boxes.push([x1, y1, x2, y2]);
  }
  return root ? { root, boxes } : null;
};

type IdbNode = { type?: unknown; frame?: { x: number; y: number; width: number; height: number } } & Record<string, unknown>;

/**
 * As secretBoxes, from `idb ui describe-all`'s JSON (iOS): the Application element's frame is the
 * screen, and every element a string attribute of which (label, value, id) holds a secret is boxed,
 * rounded outward to whole points. Null when the output isn't the tree or holds the application
 * alone: a screen mid-transition reads as an empty tree, which can't clear the frame for a model.
 */
export const secretBoxesIdb = (json: string, secrets: string[]): Pick<Mask, "root" | "boxes"> | null => {
  let nodes: unknown;
  try {
    nodes = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(nodes)) return null;
  const framed = (nodes as IdbNode[]).filter((n) => n && typeof n.frame?.width === "number" && typeof n.frame.height === "number");
  const app = framed.find((n) => n.type === "Application");
  if (!app?.frame || framed.length < 2) return null;
  const needles = secrets.map((s) => s.toLowerCase());
  const boxes: Mask["boxes"] = framed
    .filter((n) => {
      const text = Object.values(n)
        .filter((value): value is string => typeof value === "string")
        .join(" ")
        .toLowerCase();
      return needles.some((needle) => text.includes(needle));
    })
    .map(({ frame }) => {
      const { x, y, width, height } = frame as NonNullable<IdbNode["frame"]>;
      return [Math.floor(x), Math.floor(y), Math.ceil(x + width), Math.ceil(y + height)];
    });
  return { root: [Math.round(app.frame.x + app.frame.width), Math.round(app.frame.y + app.frame.height)], boxes };
};

/** The secrets' boxes from idb on an iOS simulator, or null to fall back to Maestro. */
const iosMask = (deviceId: string): Mask | null => {
  const tree = run("idb", ["ui", "describe-all", "--udid", toolId(deviceId)], { timeoutMinutes: 1 });
  if (tree.status !== 0) return null;
  const found = secretBoxesIdb(tree.stdout, accountSecrets());
  return found ? { ...found, hierarchy: true } : null;
};

/** The secrets' boxes from uiautomator on an Android device, or null to fall back to Maestro. */
const androidMask = (deviceId: string): Mask | null => {
  const dump = adb(toolId(deviceId), ["exec-out", "uiautomator", "dump", "/dev/tty"]);
  if (dump.status !== 0 || !dump.stdout.includes("<hierarchy")) return null;
  const found = secretBoxesXml(dump.stdout, accountSecrets());
  return found ? { ...found, hierarchy: true } : null;
};

/** Saves the capture point's screen and its mask into `dir`; a failed screenshot leaves neither. */
export const captureScreen = (deviceId: string, dir: string): void => {
  try {
    screenshot(deviceId, join(dir, "screen.png"));
  } catch (error) {
    // screenshot() creates the file first; an empty one would read as a capture-size failure.
    rmSync(join(dir, "screen.png"), { force: true });
    const message = error instanceof Stop ? error.failure.message : error instanceof Error ? error.message : String(error);
    writeFileSync(join(dir, "screen-error.txt"), `${message}\n`);
    return;
  }
  const fast = platformOf(deviceId) === "android" ? androidMask(deviceId) : iosMask(deviceId);
  const tree = fast ? null : withScratchTmp(process.env, (env) => run("maestro", ["--device", toolId(deviceId), "hierarchy", "--compact", "--no-reinstall-driver"], { env, timeoutMinutes: 2 }));
  const mask: Mask =
    fast ?? (tree?.status === 0 ? { ...secretBoxes(tree.stdout, accountSecrets()), hierarchy: true } : { root: [0, 0], boxes: [], hierarchy: false });
  writeFileSync(join(dir, "mask.json"), `${JSON.stringify(mask)}\n`);
};
