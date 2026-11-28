// Types for the parts of package.mjs that other tools (the E2E harness) import.
export const STAGE_DIR: string;
export const RELEASE_DIR: string;
export const APP_PATH: string;
export const APP_ID: string;
export const PRODUCT_NAME: string;
export const SERVER_CHUNK: RegExp;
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
