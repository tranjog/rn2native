// Reading the RN app's JS and TS: parsing (Babel, error-tolerant), walking the tree, and the string
// constants an expression stands for. Shared by the analysis's readers.

import { parse } from "@babel/parser";

import { RnTree } from "./tree.ts";

export type Node = Record<string, any> & { type: string };

export const SOURCE = /\.(?:[jt]sx?)$/;

export const parseSource = (code: string, path: string): Node | null => {
  try {
    return parse(code, {
      sourceType: "module",
      errorRecovery: true,
      plugins: [/\.tsx?$/.test(path) ? "typescript" : "flow", "jsx", "decorators-legacy", "classProperties"],
    }) as unknown as Node;
  } catch {
    return null;
  }
};

/** Every node under `node`, with its ancestors (nearest last). */
export const walk = (node: unknown, visit: (node: Node, ancestors: Node[]) => void, ancestors: Node[] = []): void => {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, ancestors);
    return;
  }
  if (!node || typeof node !== "object" || typeof (node as Node).type !== "string") return;
  const current = node as Node;
  visit(current, ancestors);
  const next = [...ancestors, current];
  for (const [key, value] of Object.entries(current)) {
    if (key === "loc" || key === "start" || key === "end" || key === "leadingComments" || key === "trailingComments" || key === "extra") continue;
    if (value && typeof value === "object") walk(value, visit, next);
  }
};

export type SourceFile = { path: string; code: string; ast: Node };

/** An expression without the wrappers that don't change its value: `as const`, `satisfies`, Object.freeze(…). */
export const unwrap = (node: Node | undefined): Node | undefined => {
  if (!node) return node;
  if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) return unwrap(node.expression);
  if (node.type === "CallExpression" && dotted(node.callee) === "Object.freeze") return unwrap(node.arguments[0]);
  return node;
};

/**
 * String constants: `const A = "x"`, `const R = { A: "x", B: { C: "y" } }` (frozen or `as const`
 * too), `enum R { A = "x" }`, by name (`A`, `R.A`, `R.B.C`).
 */
export const constants = (files: SourceFile[]): Map<string, string> => {
  const out = new Map<string, string>();
  // Each file's top-level string constants, for shorthand properties: export default { SERVER } with const SERVER = "server".
  const strings = new Map<string, Map<string, string>>();
  for (const file of files) {
    const own = new Map<string, string>();
    for (const statement of file.ast.program?.body ?? []) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      for (const d of declaration?.type === "VariableDeclaration" ? declaration.declarations : []) {
        const init = unwrap(d.init);
        if (d.id?.type === "Identifier" && init?.type === "StringLiteral") own.set(d.id.name, init.value);
      }
    }
    strings.set(file.path, own);
  }
  let current: SourceFile | null = null;
  const object = (prefix: string, node: Node | undefined, depth = 0) => {
    const value = unwrap(node);
    if (value?.type === "Identifier" && current && strings.get(current.path)?.has(value.name)) out.set(prefix, strings.get(current.path)!.get(value.name)!);
    if (value?.type === "StringLiteral") out.set(prefix, value.value);
    else if (value?.type === "TemplateLiteral" && value.expressions.length === 0) out.set(prefix, value.quasis[0]?.value.cooked ?? "");
    else if (value?.type === "ObjectExpression" && depth < 4)
      for (const prop of value.properties ?? []) {
        const key = prop.key?.name ?? prop.key?.value;
        if (prop.type === "ObjectProperty" && key !== undefined && !prop.computed) object(`${prefix}.${key}`, prop.value, depth + 1);
      }
  };
  // A default-exported object, under the names files import it as (import Screens from "./screens").
  const defaultNames = new Map<string, string[]>();
  for (const file of files)
    for (const statement of file.ast.program?.body ?? [])
      if (statement.type === "ImportDeclaration")
        for (const specifier of statement.specifiers ?? [])
          if (specifier.type === "ImportDefaultSpecifier") {
            const base = String(statement.source?.value ?? "").split("/").pop() ?? "";
            defaultNames.set(base, [...(defaultNames.get(base) ?? []), specifier.local.name]);
          }
  for (const file of files) {
    current = file;
    const base = file.path.split("/").pop()!.replace(/\.[jt]sx?$/, "");
    for (const statement of file.ast.program?.body ?? [])
      if (statement.type === "ExportDefaultDeclaration" && unwrap(statement.declaration)?.type === "ObjectExpression")
        for (const name of new Set(defaultNames.get(base) ?? [])) object(name, statement.declaration);
    walk(file.ast, (node) => {
      if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") object(node.id.name, node.init);
      if (node.type === "TSEnumDeclaration")
        // Babel 8 puts the members in a TSEnumBody; earlier parsers, on the declaration.
        for (const member of node.body?.members ?? node.members ?? []) {
          const key = member.id?.name ?? member.id?.value;
          if (key && member.initializer?.type === "StringLiteral") out.set(`${node.id.name}.${key}`, member.initializer.value);
        }
    });
  }
  return out;
};

/** An expression's dotted name: `Routes.Home` → "Routes.Home". */
export const dotted = (node: Node | undefined): string | null => {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "ThisExpression") return "this";
  if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !node.computed) {
    const object = dotted(node.object);
    return object && node.property?.type === "Identifier" ? `${object}.${node.property.name}` : null;
  }
  return null;
};

/** A string an expression stands for: a literal, a plain template, or a known constant. */
export const stringOf = (node: Node | undefined, known: Map<string, string>): string | null => {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? null;
  if (node.type === "JSXExpressionContainer") return stringOf(node.expression, known);
  if (node.type === "TSAsExpression") return stringOf(node.expression, known);
  const name = dotted(node);
  return name ? (known.get(name) ?? null) : null;
};

export const jsxName = (node: Node | undefined): string | null => {
  if (!node) return null;
  if (node.type === "JSXIdentifier") return node.name;
  if (node.type === "JSXMemberExpression") {
    const object = jsxName(node.object);
    return object ? `${object}.${node.property.name}` : null;
  }
  return null;
};

export const attribute = (element: Node, name: string): Node | undefined =>
  element.openingElement?.attributes?.find((a: Node) => a.type === "JSXAttribute" && a.name?.name === name)?.value;


export const load = (tree: RnTree, path: string): SourceFile | null => {
  const code = tree.read(path);
  const ast = code === null ? null : parseSource(code, path);
  return ast ? { path, code: code!, ast } : null;
};


/** The app's JS and TS sources, parsed: its source folders and its root entry files; tests and type declarations left out. */
export const appSources = (tree: RnTree, sourceDirs: string[]): SourceFile[] => {
  const paths = sourceDirs.flatMap((dir) => tree.files(dir, (path) => SOURCE.test(path) && !/\.(test|spec)\.|__tests__|__mocks__|\.d\.ts$/.test(path)));
  for (const entry of ["App.tsx", "App.ts", "App.jsx", "App.js", "index.js", "index.ts", "index.tsx", "index.jsx"]) if (tree.read(entry) !== null) paths.push(entry);
  return [...new Set(paths)].map((path) => load(tree, path)).filter((file): file is SourceFile => file !== null);
};
