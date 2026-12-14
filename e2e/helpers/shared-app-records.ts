// Where the shared app (helpers/shared-app.ts) records each worker's launch and close. Kept apart from
// shared-app.ts so global setup can clear them without loading the launch helpers.
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * One line per worker launch (`launchMs`): the launch no longer shows in a test's own duration, so
 * a before/after comparison from the `*-records.jsonl` files adds these back.
 */
export const LAUNCHES_FILE = resolve(here, "../test-results", "shared-app-launches.jsonl");

/** One line per worker close (`TeardownRecord`). */
export const TEARDOWNS_FILE = resolve(here, "../test-results", "shared-app-teardowns.jsonl");

/**
 * Starts both files empty. Global setup calls it where it resets the phases' records (once per run,
 * so the lanes of one run.mjs run add to the same files), so they only ever hold this run's lines.
 */
export function resetSharedAppRecords(): void {
  for (const f of [LAUNCHES_FILE, TEARDOWNS_FILE]) rmSync(f, { force: true });
}
