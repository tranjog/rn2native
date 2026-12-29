// Reading an RN app's source tree: what the detectors share. Read-only; never runs the app's code.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** A fact rn2native found, with the files it read it from (relative to the RN app). */
export type Fact<T> = { value: T; from: string[] };

/** Something only the owner can settle: what it's about, why, and the config key that settles it. */
/** `suggested`: a value rn2native read from the source but can't be sure of, offered as the answer. */
export type Question = { id: string; key: string; message: string; suggested?: string };

export type PackageJson = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
};

const SKIP = new Set(["node_modules", ".git", "Pods", "build", ".gradle", ".expo", "DerivedData", "vendor"]);

export class RnTree {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  path(...parts: string[]) {
    return join(this.root, ...parts);
  }

  exists(...parts: string[]) {
    return existsSync(this.path(...parts));
  }

  read(...parts: string[]): string | null {
    const path = this.path(...parts);
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : null;
  }

  json<T = Record<string, any>>(...parts: string[]): T | null {
    const text = this.read(...parts);
    if (text === null) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  list(...parts: string[]): string[] {
    const path = this.path(...parts);
    return existsSync(path) && statSync(path).isDirectory() ? readdirSync(path).sort() : [];
  }

  /** Files under `dir` (relative to the app) whose relative path `pick` accepts; build and dependency folders skipped. */
  files(dir: string, pick: (path: string) => boolean, limit = 20_000): string[] {
    const out: string[] = [];
    const walk = (abs: string) => {
      for (const name of existsSync(abs) ? readdirSync(abs).sort() : []) {
        if (out.length >= limit) return;
        if (SKIP.has(name) || name.startsWith(".")) continue;
        const child = join(abs, name);
        const stat = statSync(child);
        if (stat.isDirectory()) walk(child);
        else {
          const rel = relative(this.root, child);
          if (pick(rel)) out.push(rel);
        }
      }
    };
    const start = this.path(dir);
    if (existsSync(start) && statSync(start).isDirectory()) walk(start);
    return out;
  }
}

/** The package's dependencies, development ones included. */
export const allDependencies = (pkg: PackageJson | null): Record<string, string> => ({ ...pkg?.devDependencies, ...pkg?.dependencies });
