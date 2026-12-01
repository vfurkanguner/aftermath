// Types for the parts of package.mjs that other tools (the E2E harness) import.
export const STAGE_DIR: string;
export const RELEASE_DIR: string;
export const APP_PATH: string;
export const APP_ID: string;
export const PRODUCT_NAME: string;
/** check-externals.mjs's one chunk definition: `main.js` plus everything it reaches by relative import. */
export function serverRuntimeChunks(distDir: string): string[];
/** Paths whose changes never make a work tree dirty (run artifacts, ledgers). */
export const DIRTY_EXCLUDES: readonly string[];
/** True when the work tree has a change outside `DIRTY_EXCLUDES`. */
export function worktreeDirty(): boolean;
/** Throws unless the workspace dist is exactly the last package build's output from today's inputs. */
export function checkDistFresh(): void;
/** sha256 over a file tree: `<path>\0<byteLength>\0<contents>` per file in sorted order. */
export function hashTree(dir: string, files?: string[]): string;
/** The exact entitlements the shipped app is signed with. */
export const ENTITLEMENTS: readonly string[];
/**
 * Task 2's post-build checks of the `.app` at `APP_PATH` (signature, fuses, asar contents,
 * unpacked modes, `claude --version`, stamp); throws on the first failure.
 */
export function postChecks(
  stamp: { commit: string; dirty: boolean; builtAt: string; distSha256: Record<string, string> },
  expectedFuses: Record<string, boolean>,
): Promise<void>;
/** Device panel Task 5: the iOS device helper's name in Contents/Resources. */
export const DEVICE_HELPER: string;
/** Where the device helper's third-party notices ship inside app.asar. */
export const DEVICE_HELPER_NOTICES_ASAR: string;
