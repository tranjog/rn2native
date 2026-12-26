// shared/test-ids/, from the RN source (rn_sources.source_dirs) and init's analysis of its navigation:
//
//   test-ids.json         ids: every literal testID (or nativeID) the app renders, grouped by its first
//                         word: "login-heading" → Login.Heading, "Cart_Total" → Cart.Total.
//                         listItems: testIDs that end in a value (`card-${item.id}`), as a prefix and
//                         <contentId>. screens: each route's screen, with its file, root test ID and routes.
//   native-test-ids.json  native elements with no RN counterpart that flows touch: the project's own,
//                         kept as it is (an empty one the first time).
//
// The native apps get these as a Swift enum (TestID) and a Kotlin object (TestTags).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { type Node, type SourceFile, SOURCE, attribute, parseSource, walk } from "../analyze/ast.ts";
import { configFile } from "../home.ts";
import { type Generator, type Output, REF, ROOT, json, trackedFiles } from "./lib.ts";
import { rnSources } from "./sources.ts";

const ATTRIBUTES = ["testID", "nativeID"];
const SEPARATOR = /[_\-.:/ ]+/;

const pascal = (text: string) =>
  text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join("");

/** "login-heading" → [Login, Heading]; "Cart_Total_Price" → [Cart, TotalPrice]; one word → [App, Word]. */
export const groupOf = (id: string): [string, string] => {
  const [first, ...rest] = id.split(SEPARATOR).filter(Boolean);
  const group = pascal(first ?? "");
  const member = pascal(rest.join(" "));
  if (!member) return ["App", group || "Id"];
  return [/^[A-Za-z]/.test(group) ? group : `Id${group}`, member];
};

type Found = { ids: Set<string>; prefixes: Map<string, string> };

/** The testIDs a file renders: literal ones, and template ones whose value comes last. */
export const findTestIds = (file: SourceFile, found: Found) => {
  const visit = (value: Node | undefined) => {
    if (!value) return;
    const node = value.type === "JSXExpressionContainer" ? value.expression : value;
    if (node?.type === "StringLiteral" && node.value.trim()) found.ids.add(node.value);
    else if (node?.type === "TemplateLiteral") {
      const quasis = node.quasis.map((q: Node) => q.value.cooked as string);
      if (node.expressions.length === 0 && quasis[0]?.trim()) found.ids.add(quasis[0]);
      // `prefix${value}`: a list item. A value in the middle has no single prefix, so it's left out.
      else if (node.expressions.length === 1 && quasis[1] === "" && quasis[0]) {
        const expression = node.expressions[0];
        found.prefixes.set(quasis[0], file.code.slice(expression.start, expression.end));
      }
    } else if (node?.type === "ConditionalExpression") {
      visit(node.consequent);
      visit(node.alternate);
    }
  };
  walk(file.ast, (node) => {
    if (node.type === "JSXElement") for (const name of ATTRIBUTES) visit(attribute(node, name));
    // { testID: "x" } passed as props, or in a style-like object.
    if (node.type === "ObjectProperty" && !node.computed && ATTRIBUTES.includes(node.key?.name ?? node.key?.value)) visit(node.value);
  });
};

type Route = { name: string; component: string | null; file: string; test_id: string | null; session?: string | null };

export const testIdsJson = (found: Found, routes: Route[]) => {
  const ids: Record<string, Record<string, string>> = {};
  for (const id of [...found.ids].sort()) {
    const [group, member] = groupOf(id);
    const members = (ids[group] ??= {});
    let key = member;
    for (let n = 2; key in members; n++) key = `${member}${n}`;
    members[key] = id;
  }
  const listItems: Record<string, { contentId: string; pattern: string }> = {};
  for (const [prefix, contentId] of [...found.prefixes].sort(([a], [b]) => a.localeCompare(b))) {
    const [group, member] = groupOf(prefix);
    let key = `${group}_${member}`;
    for (let n = 2; key in listItems; n++) key = `${group}_${member}${n}`;
    listItems[key] = { contentId, pattern: `${prefix}<contentId>` };
  }
  // A screen per route component; a component several routes show is one screen with each route.
  const screens: Record<string, { file: string; id?: string; routes: string[]; session?: string }> = {};
  for (const route of routes) {
    const name = route.component ? route.component.replace(/Screen$/, "") || route.component : route.name;
    const screen = (screens[name] ??= { file: route.file, routes: [] });
    if (route.test_id && !screen.id) screen.id = route.test_id;
    // The session the screen shows in (signed-in, signed-out), when the navigation says.
    if (route.session && !screen.session) screen.session = route.session;
    screen.routes = [...new Set([...screen.routes, route.name])].sort();
  }
  return { format: "rn2native-test-ids/1", ids, listItems, screens };
};

/** The analysis's routes that draw a screen (not a navigator holding others), with the component's file. */
const routes = (): Route[] => {
  const path = configFile("analysis.json");
  if (!existsSync(path)) throw new Error(".rn2native/analysis.json is missing: run rn2native init --rn <app> first");
  const analysis = JSON.parse(readFileSync(path, "utf8")) as { navigation?: { routes?: Array<Route & { child: string | null; screen_file?: string }> } };
  return (analysis.navigation?.routes ?? []).filter((route) => !route.child).map((route) => ({ ...route, file: route.screen_file ?? route.file }));
};

export const testIds: Generator = {
  dir: "test-ids",
  generate: (): Output => {
    const { source_dirs } = rnSources(REF);
    const found: Found = { ids: new Set(), prefixes: new Map() };
    for (const path of trackedFiles(...source_dirs).filter((p) => SOURCE.test(p) && !/\.(test|spec)\.|__tests__|__mocks__|\.d\.ts$|\.stories\./.test(p))) {
      const code = readFileSync(join(REF, path), "utf8");
      const ast = parseSource(code, path);
      if (ast) findTestIds({ path, code, ast }, found);
    }
    const output: Output = new Map();
    output.set("test-ids.json", json(testIdsJson(found, routes())));
    const native = join(ROOT, "shared/test-ids/native-test-ids.json");
    output.set("native-test-ids.json", existsSync(native) ? readFileSync(native) : json({ format: "rn2native-native-test-ids/1", ids: {} }));
    return output;
  },
};
