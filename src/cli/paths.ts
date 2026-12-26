// Where a feature's code lives on each platform (the layout the templates create).

import { androidPackage, packagePath } from "../app.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { names } from "../scaffolder/scaffold.ts";
import { Stop, UsageError } from "./result.ts";

export type Platform = "ios" | "android";

export const FEATURE_ID = /^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)+$/;

export const featurePaths = (feature: string, platform: Platform) => {
  if (!FEATURE_ID.test(feature)) throw new UsageError(`"${feature}" is not a feature id like timeline.index`);
  const n = names(feature);
  if (platform === "ios")
    return {
      names: n,
      module: `ios/Modules/Sources/Features/${n.__Name__}/`,
      tests: `ios/Modules/Tests/Features/${n.__Name__}Tests/`,
      snapshots: `ios/Modules/Tests/Features/${n.__Name__}Snapshots/`,
      interface: `ios/Modules/Sources/Features/${n.__Name__}/${n.__Name__}Model.swift`,
    };
  const featurePackage = packagePath(androidPackage(`feature.${n.__package__}`));
  const pkg = `android/feature/${n.__module__}/src/main/kotlin/${featurePackage}/`;
  return {
    names: n,
    module: `android/feature/${n.__module__}/src/main/`,
    tests: `android/feature/${n.__module__}/src/test/`,
    snapshots: `android/feature/${n.__module__}/src/test/kotlin/${featurePackage}/${n.__Name__}SnapshotTest.kt`,
    interface: `${pkg}${n.__Name__}ViewModel.kt`,
  };
};

/** BLOCKED when the module hasn't been scaffolded on `platform` in `root`. */
export const requireModule = (root: string, feature: string, platform: Platform) => {
  const paths = featurePaths(feature, platform);
  if (!existsSync(join(root, paths.module)))
    throw new Stop("BLOCKED", { id: "feature-missing", message: `${paths.module} doesn't exist: rn2native scaffold apply feature ${feature} --platform ${platform}` });
  return paths;
};
