// The values of an RN app's constants, read from the source without running it: what a theme,
// a config or a constants module exports. The RN modules can't be imported in Node (they import
// react-native), so their values are evaluated from the syntax: literals, objects and arrays,
// spreads, references to other constants (across files, by name), simple arithmetic, and
// Platform.select, which keeps one platform's branch.

import { type Node, type SourceFile, dotted, unwrap, walk } from "./ast.ts";

export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

/** Which branch of Platform.select a value takes. */
export type Platform = "ios" | "android";

/** Every top-level constant in `files`, by name: `const x = …`, `export default …` as `<file>#default`. */
export const declarations = (files: SourceFile[]): Map<string, { node: Node; file: string }> => {
  const out = new Map<string, { node: Node; file: string }>();
  for (const file of files) {
    // A `let` or `var` assigned again later holds what the program sets at run time, not its first value.
    const reassigned = new Set<string>();
    walk(file.ast, (node) => {
      if (node.type === "AssignmentExpression" && node.left?.type === "Identifier") reassigned.add(node.left.name);
    });
    for (const statement of file.ast.program?.body ?? []) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "FunctionDeclaration" && declaration.id?.name && !out.has(declaration.id.name)) out.set(declaration.id.name, { node: declaration, file: file.path });
      if (declaration?.type === "VariableDeclaration")
        for (const declarator of declaration.declarations ?? [])
          if (declarator.id?.type === "Identifier" && declarator.init && !out.has(declarator.id.name) && !(declaration.kind !== "const" && reassigned.has(declarator.id.name)))
            out.set(declarator.id.name, { node: declarator.init, file: file.path });
      if (statement.type === "ExportDefaultDeclaration" && statement.declaration?.type !== "FunctionDeclaration")
        out.set(`${file.path}#default`, { node: statement.declaration, file: file.path });
      // CommonJS: module.exports = { … }.
      if (statement.type === "ExpressionStatement" && statement.expression?.type === "AssignmentExpression" && dotted(statement.expression.left) === "module.exports")
        out.set(`${file.path}#default`, { node: statement.expression.right, file: file.path });
    }
  }
  // A default-exported object is also known by its file's name (colors.js → colors), when that's free.
  for (const [key, entry] of [...out]) {
    if (!key.endsWith("#default") || unwrap(entry.node)?.type !== "ObjectExpression") continue;
    const base = entry.file.split("/").pop()!.replace(/\.[cm]?[jt]sx?$/, "");
    if (/^[A-Za-z_$][\w$]*$/.test(base) && base !== "index" && !out.has(base)) out.set(base, entry);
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
    const commonjs = statement.type === "ExpressionStatement" && statement.expression?.type === "AssignmentExpression" && dotted(statement.expression.left) === "module.exports";
    if (statement.type === "ExportDefaultDeclaration" || commonjs) {
      const value = commonjs ? statement.expression.right : statement.declaration;
      const base = file.path.split("/").pop()!.replace(/\.[cm]?[jt]sx?$/, "");
      if (value?.type === "Identifier") names.push(value.name);
      else if (unwrap(value)?.type === "ObjectExpression" && /^[A-Za-z_$][\w$]*$/.test(base) && base !== "index") names.push(base);
      else names.push(`${file.path}#default`);
    }
  }
  return names;
};

/** Keys of the production entry of a per-environment table (`{ development: …, production: … }`). */
const PRODUCTION = /^(prod|production|release|live)$/i;

/**
 * An evaluator over `files`' constants. `value(name)` is the constant's value, or undefined when it
 * can't be read. `bindings` give names a value (a config function's parameter). A per-environment
 * table read with a key known only at run time gives its production entry: the native app ships as
 * the production app's update.
 */
export const evaluator = (
  files: SourceFile[],
  platform: Platform = "android",
  { bindings = {}, guessProperties = false }: { bindings?: Record<string, Value>; guessProperties?: boolean } = {},
) => {
  const scope = declarations(files);
  // Every object literal property, by name: what `Env.NAME` holds when Env itself can't be read.
  const properties = new Map<string, Node[]>();
  for (const file of files)
    walk(file.ast, (node) => {
      if (node.type !== "ObjectProperty" || node.computed) return;
      const key = node.key?.name ?? node.key?.value;
      if (typeof key === "string") properties.set(key, [...(properties.get(key) ?? []), node.value]);
    });
  const cache = new Map<string, Value | undefined>();
  const resolving = new Set<string>();
  // A config's own helper functions (getEnvConfig(env), buildConfig({...})), called with their
  // arguments bound: their constants in order, then what they return last.
  const frames: Array<Record<string, Value | undefined>> = [];
  const call = (name: string, args: Node[]): Value | undefined => {
    const found = scope.get(name);
    const fn = unwrap(found?.node);
    if (!fn || !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(fn.type) || frames.length > 6) return undefined;
    // A helper that loops (a deep merge) builds its result step by step: not followed.
    let loops = false;
    walk(fn.body, (node) => {
      if (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(node.type) || (node.type === "CallExpression" && /^(forEach|reduce|map)$/.test(node.callee?.property?.name ?? ""))) loops = true;
    });
    if (loops) return undefined;
    const frame: Record<string, Value | undefined> = {};
    (fn.params ?? []).forEach((param: Node, i: number) => {
      if (param.type === "Identifier") frame[param.name] = evaluate(args[i]);
    });
    frames.push(frame);
    try {
      if (fn.body?.type !== "BlockStatement") return evaluate(fn.body);
      let result: Value | undefined;
      for (const statement of fn.body.body ?? []) {
        if (statement.type === "VariableDeclaration")
          for (const d of statement.declarations ?? []) if (d.id?.type === "Identifier") frame[d.id.name] = evaluate(d.init);
        if (statement.type === "ReturnStatement") result = evaluate(statement.argument);
      }
      return result;
    } finally {
      frames.pop();
    }
  };
  const guessing = new Set<string>();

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
        for (let i = frames.length - 1; i >= 0; i--) if (node.name in frames[i]) return frames[i][node.name];
        if (node.name in bindings) return bindings[node.name];
        return node.name === "undefined" ? undefined : named(node.name);
      case "LogicalExpression": {
        // Reading the build's environment (`process.env.APP_ENV ?? "development"`): its default is the
        // developer's, so for the shipped app's identity the value is unknown.
        // In a config, a part that can't be read (an environment variable, a helper's result) may hold
        // any value. A literal after it is a developer's default, so the whole is unknown; an expression
        // after it (`nameOverride || envConfig.name`) is what the app has when nothing overrides it.
        if (guessProperties) {
          const left = /^process\.env\b/.test(dotted(unwrap(node.left)) ?? "") ? undefined : evaluate(node.left);
          const right = unwrap(node.right);
          const literal = ["StringLiteral", "NumericLiteral", "BooleanLiteral", "NullLiteral"].includes(right?.type) || (right?.type === "TemplateLiteral" && !right.expressions?.length);
          if (left === undefined) return literal ? undefined : evaluate(node.right);
          if (node.operator === "??") return left ?? evaluate(node.right);
          if (node.operator === "||") return left || evaluate(node.right);
          if (node.operator === "&&") return left ? evaluate(node.right) : left;
          return undefined;
        }
        const left = evaluate(node.left);
        if (node.operator === "??") return left ?? evaluate(node.right);
        if (node.operator === "||") return left || evaluate(node.right);
        return undefined;
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const object = evaluate(node.object);
        const key = node.computed ? evaluate(node.property) : node.property?.name;
        if (key === undefined && node.computed && object && typeof object === "object" && !Array.isArray(object)) {
          const production = Object.keys(object).find((k) => PRODUCTION.test(k));
          return production ? (object as Record<string, Value>)[production] : undefined;
        }
        const found = member(object, key as string);
        if (!guessProperties || found !== undefined || object !== undefined || node.computed || typeof key !== "string") return found;
        // An object that can't be read (a validated env, a function's result): the property where
        // an object literal defines it, when that gives one value.
        if (guessing.has(key)) return undefined;
        guessing.add(key);
        const values = [...new Set((properties.get(key) ?? []).map((value) => JSON.stringify(evaluate(value) ?? null)))].filter((v) => v !== "null");
        guessing.delete(key);
        return values.length === 1 ? JSON.parse(values[0]) : undefined;
      }
      case "ConditionalExpression": {
        const test = evaluate(node.test);
        if (test !== undefined) return evaluate(test ? node.consequent : node.alternate);
        if (!guessProperties) return undefined;
        // A test that can't be read (local overrides present?): the branch that can be, when only one can.
        const [yes, no] = [evaluate(node.consequent), evaluate(node.alternate)];
        return yes === undefined ? no : no === undefined ? yes : undefined;
      }
      case "CallExpression": {
        const callee = dotted(node.callee);
        if (node.callee?.type === "MemberExpression" && node.callee.property?.name === "toString" && !node.arguments?.length) {
          const inner = evaluate(node.callee.object);
          return typeof inner === "string" || typeof inner === "number" ? String(inner) : undefined;
        }
        const method = node.callee?.type === "MemberExpression" ? node.callee.property?.name : undefined;
        if (method && ["trim", "toLowerCase", "toUpperCase"].includes(method) && !node.arguments?.length) {
          const inner = evaluate(node.callee.object);
          return typeof inner === "string" ? (method === "trim" ? inner.trim() : method === "toLowerCase" ? inner.toLowerCase() : inner.toUpperCase()) : undefined;
        }
        if (callee === "String" || callee === "Number") {
          const inner = evaluate(node.arguments?.[0]);
          return inner === undefined || inner === null || typeof inner === "object" ? undefined : callee === "String" ? String(inner) : Number(inner);
        }
        if (callee === "Platform.select") {
          const branches = evaluate(node.arguments[0]);
          return member(branches, platform) ?? member(branches, "native") ?? member(branches, "default");
        }
        // StyleSheet.create({...}), createTheme({...}), makeStyles: the object is the value.
        if (callee && /^(StyleSheet\.create|create[A-Z]?\w*Theme|createTokens|extendTheme|createBox|makeTheme)$/.test(callee)) return evaluate(node.arguments[0]);
        if (guessProperties && node.callee?.type === "Identifier") return call(node.callee.name, node.arguments ?? []);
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

