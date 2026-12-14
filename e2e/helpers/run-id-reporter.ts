import { randomUUID } from "node:crypto";
import type { Reporter } from "@playwright/test/reporter";
import { RUN_ID_ENV } from "./run-id";

/**
 * Gives each run of the tests an id of its own (`RUN_ID_ENV`), for files a spec keeps across its
 * worker restarts (helpers/dns-sd.ts `macNameGuard`). Not global setup and not the config module:
 * Playwright's test server (UI mode, the VS Code extension) runs global setup once for many runs,
 * reuses the loaded config, and keeps the output dir between runs (`preserveOutputDir`). A reporter
 * is made anew for every run, and `onBegin` comes before the run starts its workers, which copy
 * `process.env` when they start. Prints nothing.
 */
export default class RunIdReporter implements Reporter {
  onBegin(): void {
    process.env[RUN_ID_ENV] = randomUUID();
  }

  printsToStdio(): boolean {
    return false;
  }
}
