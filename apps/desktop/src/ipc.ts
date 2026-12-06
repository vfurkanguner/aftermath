/**
 * Synchronous preload → main request for `{ serverUrl, token, diagnostics }`. Never carried
 * in argv. `diagnostics` is true only in an unpackaged test run; it never reaches `window.aftermath`.
 */
export const CONFIG_CHANNEL = "aftermath:config";

export interface RendererConfig {
  readonly serverUrl: string;
  readonly token: string;
  readonly diagnostics: boolean;
  /** A paired host's window (remote access): which host. Its own global, never in `window.aftermath`. */
  readonly remote?: Omit<RemoteWindowConfig, "token"> | undefined;
}

/** What a host's window knows of its host: the id and the name. Never a key or a pin. */
export interface RemoteWindowConfig {
  readonly hostId: string;
  readonly hostName: string;
  /** That window's own token, scoped to this host (its `window.aftermath.token`); never the full token. */
  readonly token: string;
}

/**
 * Main → renderer: whether the window can be seen (`false` on minimise and hide, `true` on
 * restore and show). The Device tab closes its stream while it is `false`.
 */
export const WINDOW_SHOWN_CHANNEL = "aftermath:window-shown";

/** Synchronous preload → main query: whether the window can be seen right now (the same value). */
export const WINDOW_SHOWN_QUERY_CHANNEL = "aftermath:window-shown-query";

/**
 * Renderer → main, one way: the chosen theme's window background (`#rrggbb`). Applied at once and
 * kept, so the next window opens in that colour instead of flashing the default dark one.
 */
export const WINDOW_BACKGROUND_CHANNEL = "aftermath:window-background";

/** Renderer → main request to choose a folder; resolves to its path, or `null` when cancelled. */
export const PICK_FOLDER_CHANNEL = "aftermath:pick-folder";

/**
 * Renderer → main (Settings → Sign-in): save the owner's Google OAuth client in the Keychain and
 * hand it to the server, or clear it with `null`. Resolves when saved; nothing is returned.
 */
export const SET_GOOGLE_CLIENT_CHANNEL = "aftermath:set-google-client";

/** Renderer → main: whether a Google OAuth client is saved (a boolean, never the client). */
export const GOOGLE_CLIENT_CONFIGURED_CHANNEL = "aftermath:google-client-configured";

/**
 * Renderer → main (Settings → Sign-in): open a sign-in URL in the system browser. Only the app's
 * own server's `http://localhost:<port>/auth/…` is accepted; resolves `false` for anything else.
 */
export const OPEN_AUTH_URL_CHANNEL = "aftermath:open-auth-url";

/**
 * Renderer → main (Settings → Other Macs → Connect): open the window for a paired host, payload
 * `{ hostId }` only. Main asks its own server for the host's name; one window per host (a second
 * Connect focuses it). Resolves `false` for an unknown host.
 */
export const OPEN_REMOTE_WINDOW_CHANNEL = "aftermath:open-remote-window";

/**
 * Dictation (the composer's microphone). Renderer → main, invoke: get ready to dictate. Starts the
 * on-device recogniser (the device helper's `--speech` mode) if it is not running and asks macOS
 * for the microphone the first time. Payload `{ microphone }`: `false` skips the microphone (Settings
 * lists the recogniser's languages without a prompt). Resolves to a `DictationReadiness`.
 */
export const DICTATION_PREPARE_CHANNEL = "aftermath:dictation-prepare";

/** Renderer → main, send: `{ id, locale, words }`, a new dictation (one at a time; it replaces any other). */
export const DICTATION_START_CHANNEL = "aftermath:dictation-start";

/** Renderer → main, send: `{ id, pcm }`, the next chunk of audio (Int16 LE, mono, 16 kHz, a `Uint8Array`). */
export const DICTATION_AUDIO_CHANNEL = "aftermath:dictation-audio";

/** Renderer → main, send: `{ id }`, the speaker is done; the text is finalised, then `done`. */
export const DICTATION_STOP_CHANNEL = "aftermath:dictation-stop";

/** Renderer → main, send: `{ id }`, drop the dictation; `done` comes back with `cancelled`. */
export const DICTATION_CANCEL_CHANNEL = "aftermath:dictation-cancel";

/** Main → renderer: a `DictationEvent` for the dictation this window started. */
export const DICTATION_EVENT_CHANNEL = "aftermath:dictation-event";

/** Why dictation cannot start; the renderer words each one. */
export type DictationUnavailable =
  | "unsupported-os"
  | "no-helper"
  | "engine-unavailable"
  | "helper-failed"
  | "mic-denied"
  | "mic-restricted";

export type DictationReadiness =
  | {
      readonly ok: true;
      readonly locales: readonly string[];
      readonly installed: readonly string[];
      /** E2E with the speech stand-in: the page feeds synthetic silence, no microphone is opened. */
      readonly fakeMicrophone?: boolean;
    }
  | { readonly ok: false; readonly reason: DictationUnavailable };

/** What the recogniser says about one dictation (the helper's `--speech` output, checked). */
export type DictationEvent =
  | { readonly type: "state"; readonly id: string; readonly state: "preparing" | "downloading" | "listening" }
  | { readonly type: "text"; readonly id: string; readonly final: string; readonly volatile: string }
  | { readonly type: "error"; readonly id: string; readonly reason: string; readonly detail: string }
  | { readonly type: "done"; readonly id: string; readonly text: string; readonly cancelled: boolean };
