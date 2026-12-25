import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { ROOT } from "../lib.ts";
import { TOOL } from "../../home.ts";

const CONFIG = join(ROOT, "ios/apollo-codegen-config.json");
const PACKAGE = join(TOOL, "apollo-ios");
const OUTPUT = "ios/Modules/Sources/MMGraphQL";

/** Builds apollo-ios (cached by SwiftPM) and runs it on a copy of the config that writes to a temp dir. */
const generate = (): Map<string, Buffer> => {
  execFileSync("swift", ["build", "-c", "release", "--package-path", PACKAGE], { stdio: ["ignore", "ignore", "inherit"] });
  const binary = join(
    execFileSync("swift", ["build", "-c", "release", "--package-path", PACKAGE, "--show-bin-path"], { encoding: "utf8" }).trim(),
    "rn2native-apollo-ios",
  );
  const config = JSON.parse(readFileSync(CONFIG, "utf8"));
  const base = resolve(ROOT, "ios");
  const temp = mkdtempSync(join(tmpdir(), "rn2native-apollo-ios-"));
  try {
    config.input.schemaSearchPaths = config.input.schemaSearchPaths.map((path: string) => resolve(base, path));
    config.input.operationSearchPaths = config.input.operationSearchPaths.map((path: string) => resolve(base, path));
    config.output.schemaTypes.path = join(temp, "out");
    writeFileSync(join(temp, "config.json"), JSON.stringify(config));
    execFileSync(binary, [join(temp, "config.json")], { stdio: ["ignore", "ignore", "inherit"] });
    const out = join(temp, "out");
    const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    return new Map(
      files.map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [`${OUTPUT}/${relative(out, path)}`, readFileSync(path)];
      }),
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

export const apolloIos = { owns: [OUTPUT], generate };
