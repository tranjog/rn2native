// shared/strings/, from the RN source, which hardcodes its copy.
//   en.json      the copy both apps show
//   manual-day-instructions.json  workout points per manual day, which RN keeps outside its content
//   review.json  single-word literals that might be copy; decide them in strings.overrides.json
// strings.overrides.json also holds the owner's copy corrections (`corrections` by en.json key,
// `instructionCorrections` by workout point), each with the RN text it replaces.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@babel/parser";

import { type Generator, type Output, REF, ROOT, json, trackedFiles } from "./lib.ts";
import { configFile } from "../home.ts";

type Node = { type: string; loc?: { start: { line: number } }; [key: string]: any };
type Found = { value: string; kind: string; source: string };

const USER_PROPS = new Set([
  "accessibilityHint", "accessibilityLabel", "body", "buttonLabel", "buttonText", "cancelText",
  "confirmText", "description", "header", "heading", "label", "message", "placeholder", "subtitle",
  "tabs", "text", "title",
]);
const USER_KEYS = new Set([
  "body", "buttonLabel", "buttonText", "description", "heading", "label", "message", "placeholder",
  "subtitle", "text", "title",
]);
const NON_TEXT_PROPS = new Set([
  "animationType", "autoCapitalize", "autoComplete", "color", "fontFamily", "hitSlop", "id",
  "keyboardType", "name", "nativeID", "pointerEvents", "preset", "resizeMode", "returnKeyType",
  "source", "style", "testID", "textContentType", "type", "uri", "variant",
]);
const SILENT_CALLS = /^(console\.|require$|navigation\.|navigate$|push$|replace$|itemTestId$|storage\.|load|save|remove|createMMKV$|Platform\.select$|useRoute$|Error$|getItem$|setItem$)/;
const EXCLUDED = /^app\/(services\/app-data\/data\/|services\/parity-probe\/|constants\/testIds|constants\/manual-day-instructions|models\/|theme\/|utils\/ignore-warnings|.*\.d\.ts$|.*\.test\.)/;
const NOISE = /\dpx\b|^(query|mutation)\s|yyyy|^d{1,2} M+$|^to (top|bottom|left|right)$|^rgba?\(/;
const SKIPPED_KEYS = new Set(["loc", "start", "end", "range", "extra", "leadingComments", "trailingComments", "innerComments"]);

export const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
/**
 * A string or template literal's text as RN renders it: its line breaks are real (`"Mobility
 * \nprotocol \nintroduction"`, `"Ooops!\nSomething has\ngone wrong"`), so they stay; the spaces
 * around a break and any other run of whitespace collapse, as nothing shows them (#296). JSX text
 * goes through `normalize`, as RN joins its lines with spaces.
 */
export const keepBreaks = (text: string) =>
  text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();
const hasWords = (text: string) => /[A-Za-z]/.test(text);

const calleeName = (callee: Node): string => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed) {
    return `${calleeName(callee.object)}.${callee.property.name}`;
  }
  return "";
};

const templateText = (node: Node) => {
  let text = "";
  node.quasis.forEach((quasi: Node, index: number) => {
    text += quasi.value.cooked ?? "";
    if (index < node.expressions.length) text += `{${index}}`;
  });
  return text;
};

const looksLikeCopy = (text: string) =>
  hasWords(text) &&
  text.length > 1 &&
  !/[/\\]|^#|^https?:|_Screen|^[a-z]+[A-Z]|^[a-z_-]+$|^[A-Z_]+$|\.(png|jpe?g|mp4|ttf)$/.test(text) &&
  (text.includes(" ") || /^[A-Z][a-z]/.test(text));

const extract = (code: string, path: string, found: Found[], candidates: Found[]) => {
  const ast = parse(code, {
    plugins: path.endsWith(".tsx") ? ["jsx", "typescript"] : ["typescript"],
    sourceType: "module",
  });
  const where = (node: Node) => `${path}:${node.loc?.start.line ?? 0}`;
  const add = (text: string, kind: string, node: Node, literal = false) => {
    const value = literal ? keepBreaks(text) : normalize(text);
    if (hasWords(value)) found.push({ value, kind, source: where(node) });
  };

  const unwrap = (node: Node): Node =>
    ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)
      ? unwrap(node.expression)
      : node;

  // Literals in a position that renders as text. Anything else is walked normally.
  const shown = (raw: Node, kind: string, quiet: boolean) => {
    const node = unwrap(raw);
    if (node.type === "StringLiteral") add(node.value, kind, node, true);
    else if (node.type === "TemplateLiteral") {
      add(templateText(node), kind, node, true);
      node.expressions.forEach((expression: Node) => walk(expression, true));
    } else if (node.type === "ArrayExpression") {
      // A list of labels, as `ExerciseGuideTabs tabs={["about", "equipment"]}` (#296).
      (node.elements as Node[]).forEach((item) => item && shown(item, kind, quiet));
    } else if (node.type === "ConditionalExpression") {
      walk(node.test, true);
      shown(node.consequent, kind, quiet);
      shown(node.alternate, kind, quiet);
    } else if (node.type === "LogicalExpression") {
      if (node.operator === "&&") walk(node.left, true);
      else shown(node.left, kind, quiet);
      shown(node.right, kind, quiet);
    } else walk(node, quiet);
  };

  const element = (node: Node, quiet: boolean) => {
    for (const attribute of node.openingElement.attributes as Node[]) {
      if (attribute.type !== "JSXAttribute") {
        walk(attribute.argument, quiet);
        continue;
      }
      const name: string = attribute.name.name;
      const value: Node | null = attribute.value;
      if (!value) continue;
      if (USER_PROPS.has(name)) {
        if (value.type === "StringLiteral") add(value.value, "prop", value, true);
        else if (value.type === "JSXExpressionContainer") shown(value.expression, "prop", quiet);
      } else if (value.type === "JSXExpressionContainer") {
        walk(value.expression, quiet || NON_TEXT_PROPS.has(name));
      }
    }

    const children = (node.children as Node[]).filter(
      (child) => !(child.type === "JSXText" && !normalize(child.value)),
    );
    const mergeable =
      children.some((child) => child.type === "JSXText") &&
      children.length > 1 &&
      children.every((child) => child.type === "JSXText" || child.type === "JSXExpressionContainer");
    if (mergeable) {
      let text = "";
      let placeholders = 0;
      for (const child of node.children as Node[]) {
        if (child.type === "JSXText") text += child.value.replace(/\s*\n\s*/g, " ");
        else if (child.type === "JSXExpressionContainer") {
          const inner = unwrap(child.expression);
          if (inner.type === "StringLiteral") text += inner.value;
          else if (inner.type !== "JSXEmptyExpression") {
            text += `{${placeholders++}}`;
            shown(inner, "text", quiet);
          }
        }
      }
      add(text, "text", children[0]);
      return;
    }
    for (const child of children) {
      if (child.type === "JSXText") add(child.value, "text", child);
      else if (child.type === "JSXExpressionContainer") {
        if (child.expression.type !== "JSXEmptyExpression") shown(child.expression, "text", quiet);
      } else walk(child, quiet);
    }
  };

  function walk(node: Node | null | undefined, quiet: boolean): void {
    if (!node || typeof node.type !== "string") return;
    if (/^(Import|Export(All|Named)Declaration$)/.test(node.type) && node.source) return;
    if (node.type.startsWith("TS")) {
      if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"].includes(node.type)) walk(node.expression, quiet);
      return;
    }
    switch (node.type) {
      case "JSXElement":
        element(node, quiet);
        return;
      case "JSXFragment":
        element({ ...node, openingElement: { attributes: [] } }, quiet);
        return;
      case "StringLiteral":
        if (!quiet && looksLikeCopy(normalize(node.value))) {
          candidates.push({ value: keepBreaks(node.value), kind: "literal", source: where(node) });
        }
        return;
      case "TemplateLiteral": {
        const text = templateText(node);
        if (!quiet && looksLikeCopy(normalize(text))) candidates.push({ value: keepBreaks(text), kind: "template", source: where(node) });
        node.expressions.forEach((expression: Node) => walk(expression, quiet));
        return;
      }
      case "CallExpression": {
        const name = calleeName(node.callee);
        if (name === "StyleSheet.create") return;
        if (name === "Alert.alert") {
          (node.arguments as Node[]).slice(0, 2).forEach((argument) => shown(argument, "alert", quiet));
          (node.arguments as Node[]).slice(2).forEach((argument) => walk(argument, quiet));
          return;
        }
        walk(node.callee, quiet);
        (node.arguments as Node[]).forEach((argument) => walk(argument, quiet || SILENT_CALLS.test(name)));
        return;
      }
      case "BinaryExpression":
        walk(node.left, true);
        walk(node.right, true);
        return;
      case "SwitchCase":
        walk(node.test, true);
        (node.consequent as Node[]).forEach((statement) => walk(statement, quiet));
        return;
      case "ObjectProperty": {
        const key = node.key.name ?? node.key.value;
        if (node.computed) walk(node.key, true);
        const value = unwrap(node.value);
        if (!quiet && USER_KEYS.has(key) && ["StringLiteral", "TemplateLiteral", "ConditionalExpression"].includes(value.type)) {
          const local: Found[] = [];
          const saved = found.length;
          shown(value, "property", quiet);
          local.push(...found.splice(saved));
          candidates.push(...local);
          return;
        }
        walk(node.value, quiet || NON_TEXT_PROPS.has(key));
        return;
      }
      default:
        for (const key of Object.keys(node)) {
          if (SKIPPED_KEYS.has(key)) continue;
          const value = node[key];
          if (Array.isArray(value)) value.forEach((item) => walk(item, quiet));
          else if (value && typeof value === "object") walk(value, quiet);
        }
    }
  }

  walk(ast.program as unknown as Node, false);
};

const slugWords = (value: string) =>
  value
    .replace(/\{\d+\}/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 6)
    .join("_") || "text";

const area = (source: string) =>
  basename(source.split(":")[0]).replace(/\.tsx?$/, "").replace(/-screen$/, "").replace(/[^a-z0-9]+/gi, "_").toLowerCase();

const keyed = (items: Found[]) => {
  const entries = new Map<string, { value: string; kind: string; sources: Set<string> }>();
  for (const item of items) {
    const id = `${area(item.source)}\0${item.value}`;
    const entry = entries.get(id) ?? { value: item.value, kind: item.kind, sources: new Set<string>() };
    entry.sources.add(item.source);
    entries.set(id, entry);
  }
  const base = (id: string, value: string) => `${id.split("\0")[0]}.${slugWords(value)}`;
  const counts = new Map<string, number>();
  for (const [id, entry] of entries) {
    const key = base(id, entry.value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const output: Record<string, { kind: string; sources: string[]; value: string }> = {};
  for (const [id, entry] of entries) {
    let key = base(id, entry.value);
    if ((counts.get(key) ?? 0) > 1) {
      key += `_${createHash("sha256").update(entry.value).digest("hex").slice(0, 6)}`;
    }
    output[key] = { kind: entry.kind, sources: [...entry.sources].sort(), value: entry.value };
  }
  return output;
};

type Correction = { from: string; to: string };
type Overrides = {
  include: string[];
  exclude: string[];
  corrections?: Record<string, Correction>;
  instructionCorrections?: Record<string, string>;
  native?: Record<string, string>;
};

/** The owner's copy corrections, by en.json key; each names the RN text it replaces, so a key that
 * moved or text that changed fails the generation instead of correcting the wrong string. */
export const correct = (strings: Record<string, { value: string }>, corrections: Record<string, Correction>) => {
  for (const [key, { from, to }] of Object.entries(corrections)) {
    const entry = strings[key];
    if (!entry) throw new Error(`strings.overrides.json corrects ${key}, which the RN source doesn't have`);
    if (entry.value !== from) {
      throw new Error(`strings.overrides.json corrects ${key} from ${JSON.stringify(from)}, but RN has ${JSON.stringify(entry.value)}`);
    }
    entry.value = to;
  }
  return strings;
};

/** Copy for native elements RN doesn't have (owner-requested features), by en.json key. A key the
 * RN source also has fails the generation, so native copy never shadows RN's. */
export const addNative = (
  strings: Record<string, { kind: string; sources: string[]; value: string }>,
  native: Record<string, string>,
) => {
  for (const [key, value] of Object.entries(native)) {
    if (strings[key]) throw new Error(`strings.overrides.json adds native copy under ${key}, which the RN source already has`);
    strings[key] = { kind: "native", sources: [], value };
  }
  return strings;
};

/** The owner's corrections to the workout points, by the whole RN point; each must match one. */
export const correctPoints = (days: Record<string, string[]>, corrections: Record<string, string>) => {
  const used = new Set<string>();
  const corrected = Object.fromEntries(
    Object.entries(days).map(([day, points]) => [
      day,
      points.map((point) => {
        if (!(point in corrections)) return point;
        used.add(point);
        return corrections[point];
      }),
    ]),
  );
  const unused = Object.keys(corrections).filter((point) => !used.has(point));
  if (unused.length) throw new Error(`strings.overrides.json corrects workout points RN doesn't have: ${unused.join("; ")}`);
  return corrected;
};

export const strings: Generator = {
  dir: "strings",
  generate: async (): Promise<Output> => {
    const overrides: Overrides = JSON.parse(
      readFileSync(configFile("strings.overrides.json"), "utf8"),
    );
    const found: Found[] = [];
    const candidates: Found[] = [];
    for (const file of trackedFiles("app").filter((path) => /\.tsx?$/.test(path) && !EXCLUDED.test(path))) {
      extract(readFileSync(join(REF, file), "utf8"), file, found, candidates);
    }
    const include = new Set(overrides.include);
    const exclude = new Set(overrides.exclude);
    const usable = candidates.filter((item) => !NOISE.test(item.value));
    const promoted = (item: Found) => item.kind === "property" || item.value.includes(" ") || include.has(item.value);
    const final = [...found, ...usable.filter(promoted)].filter((item) => !exclude.has(item.value));
    const shownValues = new Set(final.map((item) => item.value));
    const pending = usable.filter((item) => !shownValues.has(item.value) && !exclude.has(item.value));
    const { manualDayInstructions } = await import(
      pathToFileURL(join(REF, "app/constants/manual-day-instructions.ts")).href
    );
    const days = Object.fromEntries(
      (manualDayInstructions as { manual_day_id: number; points: string[] }[]).map((day) => [
        String(day.manual_day_id),
        day.points.map(normalize),
      ]),
    );
    return new Map([
      [
        "en.json",
        json({
          format: "rn2native-strings/1",
          strings: addNative(correct(keyed(final), overrides.corrections ?? {}), overrides.native ?? {}),
        }),
      ],
      [
        "manual-day-instructions.json",
        json({ format: "rn2native-manual-day-instructions/1", days: correctPoints(days, overrides.instructionCorrections ?? {}) }),
      ],
      ["review.json", json({ format: "rn2native-strings-review/1", candidates: keyed(pending) })],
    ]);
  },
};
