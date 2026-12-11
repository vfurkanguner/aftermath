/**
 * E2E: a config-dir file that sets an account's scripted plan windows (see `planUsage`). No
 * imports here: the e2e reads the name from this file, so it never writes a file nobody reads.
 */
export const PLAN_USAGE_OVERRIDE_FILE = ".scripted-plan-usage.json";
