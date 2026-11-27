/**
 * Synchronous preload → main request for `{ serverUrl, token, diagnostics }`. Never carried
 * in argv. `diagnostics` is true only in an unpackaged test run; it never reaches `window.aftermath`.
 */
export const CONFIG_CHANNEL = "aftermath:config";

export interface RendererConfig {
  readonly serverUrl: string;
  readonly token: string;
  readonly diagnostics: boolean;
}

/** Renderer → main request to choose a folder; resolves to its path, or `null` when cancelled. */
export const PICK_FOLDER_CHANNEL = "aftermath:pick-folder";
