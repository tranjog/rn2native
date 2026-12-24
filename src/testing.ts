// For rn2native's own tests: the synthetic project they run against (test/fixture-project). npm test
// runs with it as the current directory, so ROOT is this project too.

import { join } from "node:path";

import { TOOL } from "./home.ts";

export const FIXTURE = join(TOOL, "test/fixture-project");
