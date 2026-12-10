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

/**
 * Main → renderer: an app menu item that acts in the page (`MENU_COMMANDS`), sent to the focused
 * window. The page owns what it does (the dock's "Reopen closed tab").
 */
export const MENU_COMMAND_CHANNEL = "aftermath:menu-command";
export const MENU_COMMANDS = ["reopen-closed-tab"] as const;
export type MenuCommand = (typeof MENU_COMMANDS)[number];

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

/** Renderer → main (Settings → Sign-in → Apple): save Sign in with Apple's client in the Keychain, or clear it with `null`. */
export const SET_APPLE_CLIENT_CHANNEL = "aftermath:set-apple-client";
/** Renderer → main: whether an Apple client is saved (a boolean, never the client). */
export const APPLE_CLIENT_CONFIGURED_CHANNEL = "aftermath:apple-client-configured";
/** Renderer → main (Settings → Sign-in → Email): save the Cloudflare sender in the Keychain, or clear it with `null`. */
export const SET_EMAIL_SENDER_CHANNEL = "aftermath:set-email-sender";
/** Renderer → main: whether an email sender is saved (a boolean, never the token). */
export const EMAIL_SENDER_CONFIGURED_CHANNEL = "aftermath:email-sender-configured";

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

/*
 * The browser pane (spec 2026-12-07): one view per chat key, owned by the main. Renderer → main
 * calls carry `{ chatKey, ... }`; every handler checks the app-page guard. Main → renderer events
 * come on `BROWSER_EVENT_CHANNEL`.
 */

/** Send: `{ chatKey, projectId, rect }`: show the chat's browser at `rect` (CSS px of the window), creating it. */
export const BROWSER_SHOW_CHANNEL = "aftermath:browser-show";
/** Send: `{ chatKey }`: take the chat's browser off the window (kept, still loaded). */
export const BROWSER_HIDE_CHANNEL = "aftermath:browser-hide";
/** Invoke: `{ chatKey, projectId, url }`: load an http(s) URL; resolves `false` when refused. */
export const BROWSER_NAVIGATE_CHANNEL = "aftermath:browser-navigate";
/** Send: `{ chatKey, action }`: back, forward, reload, stop or devtools. */
export const BROWSER_ACTION_CHANNEL = "aftermath:browser-action";
/** Send: `{ chatKey }`: the chat's Browser tab closed: its view is destroyed. */
export const BROWSER_CLOSE_CHANNEL = "aftermath:browser-close";
/** Send: `{ from, to }`: a draft became a thread; its browser moves to the thread's key. */
export const BROWSER_REKEY_CHANNEL = "aftermath:browser-rekey";
/** Invoke: `{ chatKey }`: the chat's browser state, or `null` when it has none. */
export const BROWSER_STATE_CHANNEL = "aftermath:browser-state";
/** Main → renderer: a `BrowserEvent`. */
export const BROWSER_EVENT_CHANNEL = "aftermath:browser-event";

export const BROWSER_ACTIONS = ["back", "forward", "reload", "stop", "devtools"] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export interface BrowserRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the toolbar shows of a chat's browser. `title` and `url` are the page's (untrusted text). */
export interface BrowserState {
  readonly chatKey: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The last load's failure, `null` after a good load. */
  readonly error: string | null;
}

export type BrowserEvent =
  | { readonly type: "state"; readonly state: BrowserState }
  /** The agent used the chat's browser while its tab was not showing it: the chat gets a Browser tab. */
  | { readonly type: "agent-opened"; readonly chatKey: string };
