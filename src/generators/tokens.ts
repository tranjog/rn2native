// shared/design/tokens.json, from app/theme. RN defines colors, font roles and one breakpoint;
// spacing and radii are inline in its styles, so they have no tokens to export.
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { type Generator, type Output, REF, json } from "./lib.ts";

const load = async (name: string) =>
  import(pathToFileURL(join(REF, "app/theme", `${name}.ts`)).href);

const parseColor = (value: string) => {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
  if (hex) {
    const channel = (start: number) => Number.parseInt(hex[1].slice(start, start + 2), 16);
    const alpha = hex[2] ? Number.parseInt(hex[2], 16) / 255 : 1;
    return { r: channel(0), g: channel(2), b: channel(4), a: Number(alpha.toFixed(4)) };
  }
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
  if (rgba) {
    return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: Number(rgba[4]) };
  }
  throw new Error(`Unsupported color: ${value}`);
};

export const tokens: Generator = {
  dir: "design",
  generate: async (): Promise<Output> => {
    const [{ color }, { typography }, { sizing }] = await Promise.all([
      load("color"),
      load("typography"),
      load("sizing"),
    ]);
    const colors = Object.fromEntries(
      Object.entries(color as Record<string, string>).map(([name, value]) => [
        name,
        { source: value, ...parseColor(value) },
      ]),
    );
    return new Map([
      ["tokens.json", json({ format: "rn2native-design-tokens/1", colors, fonts: typography, sizing })],
    ]);
  },
};
