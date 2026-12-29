// `npm test`'s global setup: once every test file has run, remove what the tests wrote into the
// fixture (agent runs under evidence/, git-ignored), so it doesn't pile up between runs.
import { rmSync } from "node:fs";
import { join } from "node:path";

export const globalTeardown = () => rmSync(join(import.meta.dirname, "fixture-project", "evidence"), { recursive: true, force: true });
