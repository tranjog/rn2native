// The RN app's libraries, read against defaults/rn-libraries.json: each dependency's category, role
// and native counterparts. Dependencies with native code that the table doesn't know are listed, so
// someone decides what replaces them.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { TOOL } from "../home.ts";
import { type PackageJson, allDependencies } from "./tree.ts";

export type LibraryRow = { package: string; category: string; role: string; ios?: string; android?: string; adapter?: boolean };
export type Library = LibraryRow & { version: string };

export const loadLibraryTable = (path = join(TOOL, "defaults/rn-libraries.json")): LibraryRow[] =>
  (JSON.parse(readFileSync(path, "utf8")) as { libraries: LibraryRow[] }).libraries;

const matches = (row: LibraryRow, name: string) => (row.package.endsWith("*") ? name.startsWith(row.package.slice(0, -1)) : row.package === name);

/** A dependency that likely ships native code: react-native-*, @scope/react-native-*, or one naming "native". */
export const looksNative = (name: string) => /(^|\/)(react-native-|rn-)|native/.test(name) && !["react-native", "react-native-web"].includes(name);

/** What isn't an app library: tooling, types, linters, test and build packages. */
const TOOLING = /^(@types\/|@babel\/|babel-|eslint|@eslint|prettier|typescript$|jest|@testing-library\/|metro|@react-native\/(babel-preset|eslint-config|metro-config|typescript-config|gradle-plugin|codegen)|@react-native-community\/cli|detox|ts-node|patch-package|husky|lint-staged|react-test-renderer)/;

export const inventory = (pkg: PackageJson | null, table = loadLibraryTable()): { libraries: Library[]; unmapped: string[] } => {
  const deps = allDependencies(pkg);
  const libraries: Library[] = [];
  const unmapped: string[] = [];
  for (const name of Object.keys(deps).sort()) {
    if (TOOLING.test(name) || ["react", "react-native", "expo"].includes(name)) continue;
    // An exact row wins over a prefix row.
    const row = table.find((r) => !r.package.endsWith("*") && matches(r, name)) ?? table.find((r) => matches(r, name));
    if (row) libraries.push({ ...row, package: name, version: deps[name] });
    else if (looksNative(name)) unmapped.push(name);
  }
  return { libraries, unmapped };
};

/** The roles of a category, in table order without repeats. */
export const roles = (libraries: Library[], category: string): string[] => [...new Set(libraries.filter((l) => l.category === category).map((l) => l.role))];
