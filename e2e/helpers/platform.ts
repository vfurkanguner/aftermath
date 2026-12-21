import { test } from "@playwright/test";
import { MAC_SPECS, macOnlyTestSkipReason, type MacOnlyTest } from "./platforms.mjs";

/**
 * Skips the current test off macOS, with the reason `platforms.mjs` gives (AFT-631: platform needs
 * are declared there, never as an ad hoc `process.platform` check in a spec). Call it inside a test
 * of a Linux-capable spec.
 */
export function needsMac(key: MacOnlyTest): void {
  const reason = macOnlyTestSkipReason(key, process.platform);
  test.skip(reason !== null, reason ?? "");
}

/**
 * Skips a whole macOS-only spec off macOS (call it at the spec's top level). The Playwright config
 * already leaves such a spec out there; this keeps a run that names it directly honest too.
 */
export function macOnlySpec(spec: string): void {
  test.skip(process.platform !== "darwin", `needs macOS: ${MAC_SPECS[spec] ?? spec}`);
}
