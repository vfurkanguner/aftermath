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

/**
 * Main → renderer: whether the window can be seen (`false` on minimise and hide, `true` on
 * restore and show). The Device tab closes its stream while it is `false`.
 */
export const WINDOW_SHOWN_CHANNEL = "aftermath:window-shown";

/** Synchronous preload → main query: whether the window can be seen right now (the same value). */
export const WINDOW_SHOWN_QUERY_CHANNEL = "aftermath:window-shown-query";

/** Renderer → main request to choose a folder; resolves to its path, or `null` when cancelled. */
export const PICK_FOLDER_CHANNEL = "aftermath:pick-folder";

/**
 * Renderer → main (Settings → Sign-in): save the owner's Google OAuth client in the Keychain and
 * hand it to the server, or clear it with `null`. Resolves when saved; nothing is returned.
 */
export const SET_GOOGLE_CLIENT_CHANNEL = "aftermath:set-google-client";

/** Renderer → main: whether a Google OAuth client is saved (a boolean, never the client). */
export const GOOGLE_CLIENT_CONFIGURED_CHANNEL = "aftermath:google-client-configured";
