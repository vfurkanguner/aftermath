import { SANDBOX_SKIP_MARKER } from "@aftermath/contracts";

/*
 * A test that needs what the merge check's sandbox withholds by design skips itself there
 * (`AFTERMATH_SANDBOXED_CHECK=1`), and says so: it prints `SANDBOX_SKIP_MARKER <name> — <reason>`,
 * which the merge queue reads (`parseSandboxSkips`) so the card shows "N tests skipped in the
 * sandbox". A skip is never a silent pass. Review and Test still run the test.
 */

/** Whether this process runs inside the merge check's sandbox. */
export const inSandboxedCheck = (): boolean => process.env.AFTERMATH_SANDBOXED_CHECK === "1";

/**
 * `test` outside the sandbox; inside it, `test.skip` with the marker line printed once (at
 * collection, so it appears even when the runner hides skipped tests).
 */
export const sandboxSkip = <T extends { skip: unknown }>(test: T, name: string, reason: string): T | T["skip"] => {
  if (!inSandboxedCheck()) return test;
  process.stdout.write(`${SANDBOX_SKIP_MARKER} ${name} — ${reason}\n`);
  return test.skip;
};
