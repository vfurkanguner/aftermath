import { appendFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

/*
 * E2E only: an append-only record of every device call the server (and its guards, after the
 * server is gone) makes, so a test can prove from what was DONE that only fixtures were touched:
 * every simctl/xcrun call with its args, every helper and emulator spawn with its args (and the
 * emulator's AVD home), every emulator gRPC call by method and AVD, every signal to an emulator.
 * One line per call: tab-separated fields, the first naming the caller. Tokens never appear (the
 * gRPC token travels in metadata, which is not recorded).
 *
 * Switched on by `AFTERMATH_TEST_DEVICE_AUDIT` (an absolute path) in a dev/test profile only:
 * `deviceAuditPath` returns undefined for the packaged profile whatever the env says, and the
 * desktop strips every `AFTERMATH_*` variable from a packaged app's server besides.
 */

export const DEVICE_AUDIT_ENV = "AFTERMATH_TEST_DEVICE_AUDIT";
/** The guards read the audit file's path from this variable of their own env. */
export const GUARD_AUDIT_ENV = "AFTERMATH_DEVICE_GUARD_AUDIT";

let auditFile: string | undefined;

export const deviceAuditPath = (profile: string, env: NodeJS.ProcessEnv): string | undefined => {
  if (profile === "packaged") return undefined;
  const raw = env[DEVICE_AUDIT_ENV];
  return raw !== undefined && isAbsolute(raw) && normalize(raw) === raw ? raw : undefined;
};

export const setDeviceAudit = (path: string | undefined): void => {
  auditFile = path;
};

export const deviceAuditFile = (): string | undefined => auditFile;

const clean = (field: string): string => field.replace(/[\t\n\r]/g, " ");

/** Appends one call (`who` and its fields); a no-op when the audit is off. Never throws. */
export const audit = (who: string, fields: ReadonlyArray<string>): void => {
  if (auditFile === undefined) return;
  try {
    appendFileSync(auditFile, `${[who, ...fields].map(clean).join("\t")}\n`);
  } catch {
    // The audit is test instrumentation: it never breaks a device call.
  }
};
