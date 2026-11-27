/**
 * Captured once, when this module is evaluated: `main.tsx` imports it first, so it runs after
 * the preload and before any other app or library code could define the global. Only the
 * preload sets `aftermathDiagnostics`, and only in an unpackaged run that asked for diagnostics.
 * Read as an own data property: an accessor or an inherited value does not count.
 */
const ENABLED_GLOBAL = "aftermathDiagnostics";

export const DIAGNOSTICS_ENABLED: boolean =
  Object.getOwnPropertyDescriptor(window, ENABLED_GLOBAL)?.value === true;
