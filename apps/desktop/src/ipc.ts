/**
 * Synchronous preload → main request for `{ serverUrl, token, diagnostics }`. Never carried
 * in argv. `diagnostics` is true only in an unpackaged test run; it never reaches `window.aftermath`.
 */
export const CONFIG_CHANNEL = "aftermath:config";

export interface RendererConfig {
  readonly serverUrl: string;
  readonly token: string;
  readonly diagnostics: boolean;
  /** Initial visibility of the window, bundled so preload avoids a second sync IPC round-trip. */
  readonly windowShown?: boolean | undefined;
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

/*
 * `aftermath://` links (UI v3 P8e, `app-link.ts`). The main parses every link; the page never sees a
 * URL. Main → renderer, no payload: a link is waiting. Renderer → main, invoke, no payload: take it
 * (the newest; `null` when none). The page takes one on start too, so a cold launch's link waits for it.
 * This Mac's own window only.
 */
export const APP_LINK_READY_CHANNEL = "aftermath:app-link-ready";
export const APP_LINK_TAKE_CHANNEL = "aftermath:app-link-take";

/** What the page learns of a link: an invite link's token (its shape checked), or that one came. */
export type AppLinkEvent =
  /** Not a link: a host's window that lost its access asks for it here ("Add another Mac"). */
  | { readonly kind: "add-mac" }
  | { readonly kind: "join"; readonly token: string }
  | { readonly kind: "invalid-join" }
  | { readonly kind: "unsupported" };

/** Synchronous preload → main query: whether the window can be seen right now (the same value). */
export const WINDOW_SHOWN_QUERY_CHANNEL = "aftermath:window-shown-query";

/**
 * AFT-636: a remote host window forwards an owner-scoped desktop notification from its host
 * (`WatchRemoteNotifications`) to this Mac's notification centre; clicking it focuses that remote
 * window and sends the target back on `REMOTE_NOTIFY_CLICK_CHANNEL`.
 */
export const REMOTE_NOTIFY_CHANNEL = "aftermath:remote-notify";
export const REMOTE_NOTIFY_CLICK_CHANNEL = "aftermath:remote-notify-click";

/** Renderer → main, one way: the chosen theme's window background (`#rrggbb`). Applied at once and
 * kept, so the next window opens in that colour instead of flashing the default dark one.
 */
export const WINDOW_BACKGROUND_CHANNEL = "aftermath:window-background";

/**
 * Renderer → main (Settings › Computer use): opens System Settings at one privacy pane (`screen` or
 * `accessibility`), where the owner finds "Aftermath Computer Use". Aftermath itself never asks for
 * those permissions (decision 2026-12-12): the computer-use app asks for its own.
 */
export const OPEN_PRIVACY_PANE_CHANNEL = "aftermath:open-privacy-pane";

/** Renderer → main request to choose a folder; resolves to its path, or `null` when cancelled. */
export const PICK_FOLDER_CHANNEL = "aftermath:pick-folder";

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
 * Renderer → main, from a paired host's window that lost its access: brings this Mac's own window to
 * the front; payload `{ addMac: true }` also opens "Add another Mac" there. Resolves `false` when refused.
 */
export const SHOW_MAIN_WINDOW_CHANNEL = "aftermath:show-main-window";

/**
 * Renderer → main (pairing failed, Settings › Remote access): open System Settings › Privacy &
 * Security › Local Network. No payload: the URL is fixed in main. Resolves `false` when refused.
 */
export const OPEN_LOCAL_NETWORK_SETTINGS_CHANNEL = "aftermath:open-local-network-settings";

/**
 * Renderer → main (sign-in, "Check your email" › Open Mail): opens Apple Mail (`message://`, not the default mail app). No
 * payload: the URL is fixed in main. Resolves `false` when refused.
 */
export const OPEN_MAIL_APP_CHANNEL = "aftermath:open-mail-app";

/**
 * Dictation (the composer's microphone). Renderer → main, invoke: get ready to dictate. Starts the
 * on-device recogniser (the device helper's `--speech` mode) if it is not running and asks macOS
 * for the microphone the first time. Payload `{ microphone }`: `false` skips the microphone (Settings
 * lists the recogniser's languages without a prompt). Resolves to a `DictationReadiness`.
 */
export const DICTATION_PREPARE_CHANNEL = "aftermath:dictation-prepare";

/**
 * Renderer → main, send: `{ id, locale, words, engine }`, a new dictation (one at a time; it replaces
 * any other). `engine` "whisper" runs it on the Whisper model, or on Apple's recogniser until that is here.
 */
export const DICTATION_START_CHANNEL = "aftermath:dictation-start";

/** Renderer → main, send: `{ id, pcm }`, the next chunk of audio (Int16 LE, mono, 16 kHz, a `Uint8Array`). */
export const DICTATION_AUDIO_CHANNEL = "aftermath:dictation-audio";

/** Renderer → main, send: `{ id }`, the speaker is done; the text is finalised, then `done`. */
export const DICTATION_STOP_CHANNEL = "aftermath:dictation-stop";

/** Renderer → main, send: `{ id }`, drop the dictation; `done` comes back with `cancelled`. */
export const DICTATION_CANCEL_CHANNEL = "aftermath:dictation-cancel";

/**
 * Renderer → main, invoke: `"microphone"` or `"speech"`, opens System Settings where macOS keeps
 * that permission (the URL is fixed in main). Resolves `false` when refused.
 */
export const DICTATION_OPEN_PRIVACY_CHANNEL = "aftermath:dictation-open-privacy";

/** Main → renderer: a `DictationEvent` for the dictation this window started. */
export const DICTATION_EVENT_CHANNEL = "aftermath:dictation-event";

/**
 * Voice mode (UI v3 P8d): the agent's reply read aloud by macOS's own speech, on this Mac. Renderer →
 * main, invoke: `{ id, text, voice }` (`voice` "" picks one of the text's own language; a fresh id per utterance; it replaces any this window speaks).
 * Resolves to a `SpeechOutResult` when the speech ends, is stopped, or cannot run.
 */
export const SPEECH_OUT_SPEAK_CHANNEL = "aftermath:speech-out-speak";
/** Renderer → main, send: no payload. Stops what this window speaks; its `speak` resolves `completed: false`. */
export const SPEECH_OUT_STOP_CHANNEL = "aftermath:speech-out-stop";

/** Renderer → main, invoke: no payload. Resolves to the voices on this Mac (`SpeechVoice[]`; none without the helper). */
export const SPEECH_OUT_VOICES_CHANNEL = "aftermath:speech-out-voices";

export type SpeechOutResult =
  | { readonly ok: true; readonly completed: boolean }
  | { readonly ok: false; readonly reason: "unsupported-os" | "invalid" | "failed" };

/**
 * The Whisper model dictation can run on (Settings › Dictation). Renderer → main, invoke: its
 * `WhisperStatus`. The next three are sends without payload: download (or continue) it, stop the
 * download, delete it. Main → renderer: every new `WhisperStatus`.
 */
export const WHISPER_STATUS_CHANNEL = "aftermath:whisper-status";
export const WHISPER_DOWNLOAD_CHANNEL = "aftermath:whisper-download";
export const WHISPER_CANCEL_CHANNEL = "aftermath:whisper-cancel";
export const WHISPER_REMOVE_CHANNEL = "aftermath:whisper-remove";
export const WHISPER_EVENT_CHANNEL = "aftermath:whisper-event";

/** `size`: the whole download, in bytes. `preparing`: macOS compiles it for this Mac (a minute or two). */
export type WhisperStatus =
  | { readonly state: "absent"; readonly size: number; readonly error?: "network" | "disk" | "check" | "prepare" }
  | { readonly state: "downloading"; readonly size: number; readonly received: number }
  | { readonly state: "preparing"; readonly size: number }
  | { readonly state: "ready"; readonly size: number };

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
 * The browser pane (spec 2026-12-07; several tabs per chat, 2026-12-10): one view per Browser side
 * tab, owned by the main and keyed by chat key + side-tab id. Renderer → main calls carry
 * `{ chatKey, tabId, ... }`; every handler checks the app-page guard. Main → renderer events come
 * on `BROWSER_EVENT_CHANNEL`.
 */

/** Send: `{ chatKey, tabId, projectId, rect }`: show the tab's browser at `rect` (CSS px of the window), creating or reloading it. */
export const BROWSER_SHOW_CHANNEL = "aftermath:browser-show";
/** Send: `{ chatKey, tabId }`: take the tab's browser off the window (kept, still loaded). */
export const BROWSER_HIDE_CHANNEL = "aftermath:browser-hide";
/** Invoke: `{ chatKey, tabId, projectId, url }`: load an http(s) URL; resolves `false` when refused. */
export const BROWSER_NAVIGATE_CHANNEL = "aftermath:browser-navigate";
/** Send: `{ chatKey, tabId, action }`: back, forward, reload, stop or devtools. */
export const BROWSER_ACTION_CHANNEL = "aftermath:browser-action";
/** Send: `{ chatKey, tabId }`: the Browser tab closed: its view is destroyed. */
export const BROWSER_CLOSE_CHANNEL = "aftermath:browser-close";
/** Send: `{ from, to }`: a draft became a thread; its browser tabs move to the thread's key. */
export const BROWSER_REKEY_CHANNEL = "aftermath:browser-rekey";
/** Invoke: `{ chatKey, tabId }`: the tab's browser state, or `null` when the main has none. */
export const BROWSER_STATE_CHANNEL = "aftermath:browser-state";
/**
 * Send: `{ chatKey, tabs: [{ id, url?, title? }], active, cap }`: the chat's Browser side tabs in
 * order (new ones are registered, without a view until shown; `url`/`title`: a restored tab's last
 * page), the one the owner has active (`null`: none), and the tab cap. Never removes a tab.
 */
export const BROWSER_TABS_CHANNEL = "aftermath:browser-tabs";
/** Send: `{ id }`: reveal a finished browser download in Finder (an id the main sent; never opens it). */
export const BROWSER_REVEAL_DOWNLOAD_CHANNEL = "aftermath:browser-reveal-download";
/** Send: `{ chatKey, tabId, on, says }`: select elements on the tab's page, or stop; `says`: the line at the page's bottom, null for its own. */
export const BROWSER_PICK_CHANNEL = "aftermath:browser-pick";
/** Send: `{ chatKey, tabId, ids, mark }`: which selected elements stay, and what they say of themselves (`null`: selected). */
export const BROWSER_KEEP_PICKS_CHANNEL = "aftermath:browser-keep-picks";
/** Invoke: `{ chatKey, tabId, rect }`: that place of the page as it looks now (a `data:` JPEG), or `null`. */
export const BROWSER_REGION_CHANNEL = "aftermath:browser-region";
/** Send: `{ chatKey, tabId, text, button }`: the line over a page the agent is using; `text: null` takes it away. */
export const BROWSER_PILL_CHANNEL = "aftermath:browser-pill";
/** Main → renderer: a `BrowserEvent`. */
export const BROWSER_EVENT_CHANNEL = "aftermath:browser-event";

export const BROWSER_ACTIONS = ["back", "forward", "reload", "stop", "devtools", "take-over", "give-back"] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export interface BrowserRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the toolbar and tab strip show of a browser tab. `title` and `url` are the page's (untrusted text). */
export interface BrowserState {
  readonly chatKey: string;
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The last load's failure, `null` after a good load. */
  readonly error: string | null;
  /** The page's icon as a `data:` URL (fetched by the main), `null` for none. */
  readonly favicon: string | null;
  /** Unloaded (unused too long, or restored at launch): it loads again when shown or used. */
  readonly discarded: boolean;
  /** The owner is selecting elements on it. */
  readonly picking: boolean;
  /** Who has the page: the agent uses it now, or the owner took it from the agent. */
  readonly agent: "using" | "taken" | null;
}

/** What the owner selected on a page. All its words are the page's (untrusted text). */
export interface BrowserPick {
  readonly id: string;
  readonly kind: "button" | "link" | "field" | "heading" | "image" | "text" | "area";
  readonly label: string;
  readonly selector: string;
  readonly html: string;
  readonly url: string;
  readonly title: string;
  /** It alone, as a `data:` PNG; null when it could not be taken. */
  readonly picture: string | null;
  /** The part of the page around it, in the whole page's CSS px, and what it looked like. */
  readonly region: BrowserRect;
  readonly before: string | null;
}

/** A browser tab as the renderer registers it (`BROWSER_TABS_CHANNEL`). */
export interface BrowserTabHint {
  readonly id: string;
  readonly url?: string;
  readonly title?: string;
}

export type BrowserEvent =
  | { readonly type: "state"; readonly state: BrowserState }
  /**
   * The main made (or used, unseen) a browser tab: the agent, or a page's `window.open` / a
   * middle- or ⌘-click. The chat gets a Browser side tab of that id if it has none; `activate`:
   * it becomes the active one (a foreground open), else it is added in the background.
   */
  | { readonly type: "tab-opened"; readonly chatKey: string; readonly tabId: string; readonly activate: boolean }
  /** The agent closed a browser tab: its side tab closes. */
  | { readonly type: "tab-closed"; readonly chatKey: string; readonly tabId: string }
  /** The agent (or a foreground open) selected a browser tab of the chat. */
  | { readonly type: "selected"; readonly chatKey: string; readonly tabId: string }
  /** ⌘T / ⌘W pressed while a browser page had focus (the page never sees them). */
  | { readonly type: "shortcut"; readonly chatKey: string; readonly tabId: string; readonly id: "new-tab" | "close-tab" | "address" }
  | { readonly type: "picked"; readonly chatKey: string; readonly tabId: string; readonly pick: BrowserPick }
  /** A selected element is not on the page any more, or is again. */
  | { readonly type: "pick-gone"; readonly chatKey: string; readonly tabId: string; readonly id: string; readonly gone: boolean }
  /** A page of the tab downloaded a file into ~/Downloads: sent when it starts and when it ends. */
  | { readonly type: "download"; readonly chatKey: string; readonly tabId: string; readonly download: BrowserDownload };

export interface BrowserDownload {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly state: "progressing" | "completed" | "cancelled" | "interrupted";
}

/*
 * Chrome session import (card 2026-12-14): Settings › Browser › Browser sessions and the ask-once
 * dialog. Renderer → main invokes, app page only. Cookie values and the Chrome key never cross IPC:
 * the renderer sees profile names, site names with counts, and the import's status.
 */

/** Invoke: no payload → `ChromeImportStatus`. */
export const CHROME_IMPORT_STATUS_CHANNEL = "aftermath:chrome-import-status";
/** Invoke: no payload → `ChromeProfilesResult` (Chrome's `Local State` profiles). */
export const CHROME_IMPORT_PROFILES_CHANNEL = "aftermath:chrome-import-profiles";
/** Invoke: `{ profileDir }` → `ChromeSitesResult` (sites with cookie counts; no Keychain). */
export const CHROME_IMPORT_SITES_CHANNEL = "aftermath:chrome-import-sites";
/** Invoke: `{ profileDir, profileName, sites (null: all), projectIds }` → `ChromeImportResult` (the Keychain asks). */
export const CHROME_IMPORT_RUN_CHANNEL = "aftermath:chrome-import-run";
/** Invoke: no payload → `ChromeImportStatus` after the imported cookies are removed everywhere. */
export const CHROME_IMPORT_REMOVE_CHANNEL = "aftermath:chrome-import-remove";

export type ChromeImportFailure =
  | "no-chrome"
  | "no-profile"
  | "locked"
  | "no-cookies"
  | "bad-db"
  | "no-key"
  | "keychain-denied"
  | "failed";

export interface ChromeImportStatus {
  readonly lastImport: {
    /** Unix ms. */
    readonly at: number;
    readonly profileDir: string;
    readonly profileName: string;
    /** `null`: every site. */
    readonly sites: readonly string[] | null;
    readonly cookies: number;
  } | null;
  /** The projects whose browser holds the imported cookies. */
  readonly projects: readonly string[];
}

export interface ChromeProfileView {
  readonly dir: string;
  readonly name: string;
  readonly email: string | null;
  readonly avatar: string | null;
}

export type ChromeProfilesResult =
  | { readonly ok: true; readonly profiles: readonly ChromeProfileView[] }
  | { readonly ok: false; readonly reason: ChromeImportFailure };

export type ChromeSitesResult =
  | { readonly ok: true; readonly sites: readonly { readonly site: string; readonly cookies: number }[] }
  | { readonly ok: false; readonly reason: ChromeImportFailure };

export type ChromeImportResult =
  | {
      readonly ok: true;
      readonly status: ChromeImportStatus;
      readonly imported: number;
      readonly skipped: { readonly partitioned: number; readonly expired: number; readonly unreadable: number; readonly refused: number };
    }
  | { readonly ok: false; readonly reason: ChromeImportFailure };
