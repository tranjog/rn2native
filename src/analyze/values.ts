// The values of an RN app's constants, read from the source without running it: what a theme,
// a config or a constants module exports. The RN modules can't be imported in Node (they import
// react-native), so their values are evaluated from the syntax: literals, objects and arrays,
// spreads, references to other constants (across files, by name), simple arithmetic, and
// Platform.select, which keeps one platform's branch.

import { type Node, type SourceFile, dotted, unwrap } from "./ast.ts";

export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

/** Which branch of Platform.select a value takes. */
export type Platform = "ios" | "android";

/** Every top-level constant in `files`, by name: `const x = …`, `export default …` as `<file>#default`. */
export const declarations = (files: SourceFile[]): Map<string, { node: Node; file: string }> => {
  const out = new Map<string, { node: Node; file: string }>();
  for (const file of files)
    for (const statement of file.ast.program?.body ?? []) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "VariableDeclaration")
        for (const declarator of declaration.declarations ?? [])
          if (declarator.id?.type === "Identifier" && declarator.init && !out.has(declarator.id.name)) out.set(declarator.id.name, { node: declarator.init, file: file.path });
      if (statement.type === "ExportDefaultDeclaration" && statement.declaration?.type !== "FunctionDeclaration")
        out.set(`${file.path}#default`, { node: statement.declaration, file: file.path });
    }
  return out;
};

/** The names a file exports: `export const x`, `export { x }`, and its default export as `<file>#default`. */
export const exportsOf = (file: SourceFile): string[] => {
  const names: string[] = [];
  for (const statement of file.ast.program?.body ?? []) {
    if (statement.type === "ExportNamedDeclaration") {
      for (const declarator of statement.declaration?.declarations ?? []) if (declarator.id?.type === "Identifier") names.push(declarator.id.name);
      for (const specifier of statement.specifiers ?? []) if (specifier.local?.name) names.push(specifier.local.name);
    }
    if (statement.type === "ExportDefaultDeclaration")
      names.push(statement.declaration?.type === "Identifier" ? statement.declaration.name : `${file.path}#default`);
  }
  return names;
};

/** An evaluator over `files`' constants. `value(name)` is the constant's value, or undefined when it can't be read. */
export const evaluator = (files: SourceFile[], platform: Platform = "android") => {
  const scope = declarations(files);
  const cache = new Map<string, Value | undefined>();
  const resolving = new Set<string>();

  const named = (name: string): Value | undefined => {
    if (cache.has(name)) return cache.get(name);
    const found = scope.get(name);
    if (!found || resolving.has(name)) return undefined;
    resolving.add(name);
    const result = evaluate(found.node);
    resolving.delete(name);
    cache.set(name, result);
    return result;
  };

  const member = (object: Value | undefined, key: string | number | undefined): Value | undefined =>
    object !== null && typeof object === "object" && key !== undefined ? (object as Record<string, Value>)[key as string] : undefined;

  const evaluate = (raw: Node | undefined): Value | undefined => {
    const node = unwrap(raw);
    if (!node) return undefined;
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return node.value;
      case "NullLiteral":
        return null;
      case "TemplateLiteral": {
        let text = node.quasis[0]?.value.cooked ?? "";
        for (let i = 0; i < node.expressions.length; i++) {
          const part = evaluate(node.expressions[i]);
          if (typeof part !== "string" && typeof part !== "number") return undefined;
          text += `${part}${node.quasis[i + 1]?.value.cooked ?? ""}`;
        }
        return text;
      }
      case "UnaryExpression": {
        const inner = evaluate(node.argument);
        if (typeof inner !== "number") return undefined;
        return node.operator === "-" ? -inner : node.operator === "+" ? inner : undefined;
      }
      case "BinaryExpression": {
        const left = evaluate(node.left);
        const right = evaluate(node.right);
        if (node.operator === "+" && (typeof left === "string" || typeof right === "string") && left !== undefined && right !== undefined) return `${left}${right}`;
        if (typeof left !== "number" || typeof right !== "number") return undefined;
        return ({ "+": left + right, "-": left - right, "*": left * right, "/": right ? left / right : undefined, "%": right ? left % right : undefined } as Record<string, number | undefined>)[node.operator];
      }
      case "ObjectExpression": {
        const out: Record<string, Value> = {};
        for (const property of node.properties ?? []) {
          if (property.type === "SpreadElement") {
            const spread = evaluate(property.argument);
            if (spread && typeof spread === "object" && !Array.isArray(spread)) Object.assign(out, spread);
            continue;
          }
          if (property.type !== "ObjectProperty") continue;
          const key = property.computed ? evaluate(property.key) : (property.key?.name ?? property.key?.value);
          if (typeof key !== "string" && typeof key !== "number") continue;
          const value = evaluate(property.value);
          if (value !== undefined) out[key] = value;
        }
        return out;
      }
      case "ArrayExpression": {
        const items: Value[] = [];
        for (const element of node.elements ?? []) {
          if (element?.type === "SpreadElement") {
            const spread = evaluate(element.argument);
            if (Array.isArray(spread)) items.push(...spread);
          } else {
            const value = evaluate(element);
            if (value === undefined) return undefined;
            items.push(value);
          }
        }
        return items;
      }
      case "Identifier":
        return node.name === "undefined" ? undefined : named(node.name);
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const object = evaluate(node.object);
        const key = node.computed ? evaluate(node.property) : node.property?.name;
        return member(object, key as string);
      }
      case "ConditionalExpression":
        return undefined;
      case "CallExpression": {
        const callee = dotted(node.callee);
        if (callee === "Platform.select") {
          const branches = evaluate(node.arguments[0]);
          return member(branches, platform) ?? member(branches, "native") ?? member(branches, "default");
        }
        // StyleSheet.create({...}), createTheme({...}), makeStyles: the object is the value.
        if (callee && /^(StyleSheet\.create|create[A-Z]?\w*Theme|createTokens|extendTheme|createBox|makeTheme)$/.test(callee)) return evaluate(node.arguments[0]);
        return undefined;
      }
      default:
        return undefined;
    }
  };

  return { value: named, evaluate, scope };
};

/** `value` flattened to its leaves, the path parts joined into one camel-cased name: { primary: { 500: x } } → primary500. */
export const flatten = (value: Value, prefix = ""): Array<[string, Value]> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [[prefix, value]];
  return Object.entries(value).flatMap(([key, inner]) => {
    const name = prefix ? `${prefix}${key[0].toUpperCase()}${key.slice(1)}` : key;
    return flatten(inner, name);
  });
};

/** A CSS color the native token generator reads: #rgb, #rrggbb, #rrggbbaa, rgb(), rgba(), or a few names. */
export const COLOR = /^(#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(,\s*[\d.]+\s*)?\)|transparent|white|black)$/i;

/** Reads a name the way rn_sources.theme gives it: an exported constant (`colors`), or a path into one (`theme.colors`). */
export const lookup = (ev: ReturnType<typeof evaluator>, name: string): Value | undefined => {
  const [head, ...rest] = name.split(".");
  let value = ev.value(head);
  for (const key of rest) value = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, Value>)[key] : undefined;
  return value;
};

