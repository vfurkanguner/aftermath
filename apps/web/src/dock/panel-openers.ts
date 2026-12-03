/*
 * Phase 9 panel openers: the seam the composer, chat header and card UI call without importing
 * the dock. They live in the dock store, which holds the dockview API.
 */
export { openAccountTerminal, openSettings, runInTerminal } from "./dock-store";
export type { RunInTerminalResult } from "./dock-store";
