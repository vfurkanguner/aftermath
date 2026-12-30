import { contextBridge, ipcRenderer } from "electron";
import {
  APP_LINK_READY_CHANNEL,
  APP_LINK_TAKE_CHANNEL,
  type AppLinkEvent,
  BROWSER_ACTION_CHANNEL,
  BROWSER_CLOSE_CHANNEL,
  BROWSER_EVENT_CHANNEL,
  BROWSER_HIDE_CHANNEL,
  BROWSER_KEEP_PICKS_CHANNEL,
  BROWSER_NAVIGATE_CHANNEL,
  BROWSER_PICK_CHANNEL,
  BROWSER_PILL_CHANNEL,
  BROWSER_REGION_CHANNEL,
  BROWSER_REKEY_CHANNEL,
  BROWSER_REVEAL_DOWNLOAD_CHANNEL,
  BROWSER_SHOW_CHANNEL,
  BROWSER_STATE_CHANNEL,
  BROWSER_TABS_CHANNEL,
  type BrowserAction,
  type BrowserEvent,
  type BrowserRect,
  type BrowserState,
  type BrowserTabHint,
  CHROME_IMPORT_PROFILES_CHANNEL,
  CHROME_IMPORT_REMOVE_CHANNEL,
  CHROME_IMPORT_RUN_CHANNEL,
  CHROME_IMPORT_SITES_CHANNEL,
  CHROME_IMPORT_STATUS_CHANNEL,
  type ChromeImportResult,
  type ChromeImportStatus,
  type ChromeProfilesResult,
  type ChromeSitesResult,
  CONFIG_CHANNEL,
  DICTATION_AUDIO_CHANNEL,
  DICTATION_CANCEL_CHANNEL,
  DICTATION_EVENT_CHANNEL,
  DICTATION_OPEN_PRIVACY_CHANNEL,
  DICTATION_PREPARE_CHANNEL,
  DICTATION_START_CHANNEL,
  DICTATION_STOP_CHANNEL,
  type DictationEvent,
  type DictationReadiness,
  MENU_COMMAND_CHANNEL,
  OPEN_AUTH_URL_CHANNEL,
  OPEN_LOCAL_NETWORK_SETTINGS_CHANNEL,
  OPEN_MAIL_APP_CHANNEL,
  OPEN_REMOTE_WINDOW_CHANNEL,
  SHOW_MAIN_WINDOW_CHANNEL,
  PICK_FOLDER_CHANNEL,
  REMOTE_NOTIFY_CHANNEL,
  REMOTE_NOTIFY_CLICK_CHANNEL,
  SPEECH_OUT_SPEAK_CHANNEL,
  SPEECH_OUT_STOP_CHANNEL,
  SPEECH_OUT_VOICES_CHANNEL,
  WHISPER_CANCEL_CHANNEL,
  WHISPER_DOWNLOAD_CHANNEL,
  WHISPER_EVENT_CHANNEL,
  WHISPER_REMOVE_CHANNEL,
  WHISPER_STATUS_CHANNEL,
  type WhisperStatus,
  type SpeechOutResult,
  OPEN_PRIVACY_PANE_CHANNEL,
  WINDOW_BACKGROUND_CHANNEL,
  type RendererConfig,
  WINDOW_SHOWN_CHANNEL,
  WINDOW_SHOWN_QUERY_CHANNEL,
} from "./ipc.js";
import { IS_MAC } from "./os.js";
import type { SpeechVoice } from "./speech-out-wire.js";

/** A link event as the main sends it, re-checked (only the known kinds; a join's token a short plain string). */
const checkedAppLink = (event: unknown): AppLinkEvent | null => {
  if (typeof event !== "object" || event === null) return null;
  const { kind, token } = event as { kind?: unknown; token?: unknown };
  if (kind === "join") return typeof token === "string" && /^[A-Za-z0-9_.-]{1,160}$/.test(token) ? { kind, token } : null;
  return kind === "invalid-join" || kind === "unsupported" || kind === "add-mac" ? { kind } : null;
};

// Asked over IPC, not argv: a renderer's argv is visible to every local account via `ps`.
const raw: unknown = ipcRenderer.sendSync(CONFIG_CHANNEL);
const field = (key: "serverUrl" | "token"): string => {
  if (typeof raw !== "object" || raw === null) return "";
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
};

contextBridge.exposeInMainWorld("aftermath", {
  serverUrl: field("serverUrl"),
  token: field("token"),
});

// Test-only: present only when the main process says so (never in a packaged app). The
// renderer installs its count-only diagnostics probe when it sees this; a separate global
// so `window.aftermath` keeps exactly `serverUrl` and `token`.
if (typeof raw === "object" && raw !== null && (raw as RendererConfig).diagnostics === true) {
  contextBridge.exposeInMainWorld("aftermathDiagnostics", true);
}

// A paired host's window: which host, as its own global (`window.aftermath` keeps its two keys). The
// main sends only the id and the name; no key or pin ever reaches a renderer.
const remote = typeof raw === "object" && raw !== null ? (raw as RendererConfig).remote : undefined;
if (remote !== undefined && typeof remote.hostId === "string" && typeof remote.hostName === "string") {
  contextBridge.exposeInMainWorld("aftermathRemote", { hostId: remote.hostId, hostName: remote.hostName });
}

// Whether the window can be seen: carried in the initial config response (one sync IPC instead of
// two), falling back to the legacy query channel when omitted, then kept by every event.
const initialShown =
  typeof raw === "object" && raw !== null && typeof (raw as RendererConfig).windowShown === "boolean"
    ? (raw as RendererConfig).windowShown!
    : ipcRenderer.sendSync(WINDOW_SHOWN_QUERY_CHANNEL) !== false;
let windowShown = initialShown;
ipcRenderer.on(WINDOW_SHOWN_CHANNEL, (_event: unknown, shown: unknown) => {
  windowShown = shown === true;
});

/**
 * What only macOS can do is left out elsewhere, and the page hides what it has no bridge for: System
 * Settings' panes, the Mail app, Chrome's Keychain-sealed cookies, Apple's speech in and out.
 */
const mac = IS_MAC;

/**
 * Chrome session import (Settings › Browser › Browser sessions): profile and site names only;
 * cookie values and the Chrome key never reach a renderer.
 */
const chromeImport = {
  status: (): Promise<ChromeImportStatus> => ipcRenderer.invoke(CHROME_IMPORT_STATUS_CHANNEL),
  profiles: (): Promise<ChromeProfilesResult> => ipcRenderer.invoke(CHROME_IMPORT_PROFILES_CHANNEL),
  sites: (profileDir: string): Promise<ChromeSitesResult> => ipcRenderer.invoke(CHROME_IMPORT_SITES_CHANNEL, { profileDir }),
  run: (profileDir: string, profileName: string, sites: readonly string[] | null, projectIds: readonly string[]): Promise<ChromeImportResult> =>
    ipcRenderer.invoke(CHROME_IMPORT_RUN_CHANNEL, { profileDir, profileName, sites: sites === null ? null : [...sites], projectIds: [...projectIds] }),
  remove: (): Promise<ChromeImportStatus> => ipcRenderer.invoke(CHROME_IMPORT_REMOVE_CHANNEL),
};

/** Apple's speech, in and out (`mac` only). */
const speech = {
  /**
   * Dictation in the composer: the on-device recogniser, fed the microphone's samples by the
   * renderer. `prepare` first (it asks macOS for the microphone the first time), then one dictation
   * at a time by its id; `onDictation` hears this window's dictations only and returns its remover.
   */
  dictation: {
    /** `{ microphone: false }`: the recogniser only, no microphone prompt (Settings' language list). */
    prepare: (options?: { microphone?: boolean }): Promise<DictationReadiness> =>
      ipcRenderer.invoke(DICTATION_PREPARE_CHANNEL, { microphone: options?.microphone !== false }),
    start: (id: string, locale: string, words: readonly string[], engine: "apple" | "whisper"): void =>
      ipcRenderer.send(DICTATION_START_CHANNEL, { id, locale, words: [...words], engine }),
    audio: (id: string, pcm: Uint8Array): void => ipcRenderer.send(DICTATION_AUDIO_CHANNEL, { id, pcm }),
    stop: (id: string): void => ipcRenderer.send(DICTATION_STOP_CHANNEL, { id }),
    cancel: (id: string): void => ipcRenderer.send(DICTATION_CANCEL_CHANNEL, { id }),
    /** System Settings, where macOS keeps the refused permission. */
    openPrivacySettings: (kind: "microphone" | "speech"): Promise<boolean> => ipcRenderer.invoke(DICTATION_OPEN_PRIVACY_CHANNEL, kind),
    onEvent: (listener: (event: DictationEvent) => void): (() => void) => {
      const handler = (_event: unknown, payload: DictationEvent): void => listener(payload);
      ipcRenderer.on(DICTATION_EVENT_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(DICTATION_EVENT_CHANNEL, handler);
      };
    },
  },
  /** The Whisper model dictation can run on: its state, and downloading or deleting it. */
  whisper: {
    status: (): Promise<WhisperStatus | null> => ipcRenderer.invoke(WHISPER_STATUS_CHANNEL),
    download: (): void => ipcRenderer.send(WHISPER_DOWNLOAD_CHANNEL),
    cancel: (): void => ipcRenderer.send(WHISPER_CANCEL_CHANNEL),
    remove: (): void => ipcRenderer.send(WHISPER_REMOVE_CHANNEL),
    onStatus: (listener: (status: WhisperStatus) => void): (() => void) => {
      const handler = (_event: unknown, status: WhisperStatus): void => listener(status);
      ipcRenderer.on(WHISPER_EVENT_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(WHISPER_EVENT_CHANNEL, handler);
      };
    },
  },
  /**
   * Voice mode (UI v3 P8d): a reply read aloud by macOS's own speech. `speak` resolves when the
   * speech ends (`completed`), is stopped, or cannot run; a new one stops the last.
   */
  speechOut: {
    speak: (id: string, text: string, voice: string): Promise<SpeechOutResult> =>
      ipcRenderer.invoke(SPEECH_OUT_SPEAK_CHANNEL, { id, text, voice }),
    voices: (): Promise<SpeechVoice[]> => ipcRenderer.invoke(SPEECH_OUT_VOICES_CHANNEL),
    stop: (): void => ipcRenderer.send(SPEECH_OUT_STOP_CHANNEL),
  },
};

// A separate global so `window.aftermath` keeps exactly `serverUrl` and `token`.
contextBridge.exposeInMainWorld("aftermathShell", {
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke(PICK_FOLDER_CHANNEL),
  /** Settings → Computer use: System Settings at that privacy pane. */
  ...(mac ? { openPrivacyPane: (pane: "screen" | "accessibility"): void => ipcRenderer.send(OPEN_PRIVACY_PANE_CHANNEL, pane) } : {}),
  /** The theme's background, so the window (and the next one) opens in it. */
  setWindowBackground: (color: string): void => ipcRenderer.send(WINDOW_BACKGROUND_CHANNEL, color),
  /** Sign-in: opens the server's own `/auth/…` URL in the system browser; `false` when refused. */
  openAuthUrl: (url: string): Promise<boolean> => ipcRenderer.invoke(OPEN_AUTH_URL_CHANNEL, url),
  /** Whether the window can be seen right now. */
  windowShown: (): boolean => windowShown,
  /** Settings → Other Macs → Connect: opens (or focuses) the paired host's window; `false` when refused. */
  openRemoteWindow: (hostId: string): Promise<boolean> => ipcRenderer.invoke(OPEN_REMOTE_WINDOW_CHANNEL, { hostId }),
  /** A host's window: this Mac's own window comes to the front; `addMac` opens "Add another Mac" there. */
  showMainWindow: (addMac: boolean): Promise<boolean> => ipcRenderer.invoke(SHOW_MAIN_WINDOW_CHANNEL, { addMac }),
  /** Opens System Settings › Privacy & Security › Local Network; `false` when refused. */
  ...(mac ? { openLocalNetworkSettings: (): Promise<boolean> => ipcRenderer.invoke(OPEN_LOCAL_NETWORK_SETTINGS_CHANNEL) } : {}),
  /** Opens the Mail app (sign-in, "Check your email"); `false` when refused. */
  ...(mac ? { openMailApp: (): Promise<boolean> => ipcRenderer.invoke(OPEN_MAIL_APP_CHANNEL) } : {}),
  /** Calls `listener` with each app menu item that acts in the page (File › Reopen Closed Tab); returns its remover. */
  onMenuCommand: (listener: (command: string) => void): (() => void) => {
    const handler = (_event: unknown, command: unknown): void => {
      if (typeof command === "string") listener(command);
    };
    ipcRenderer.on(MENU_COMMAND_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(MENU_COMMAND_CHANNEL, handler);
    };
  },
  /** Calls `listener` with whether the window can be seen, on every minimise/hide/restore/show; returns its remover. */
  onWindowShown: (listener: (shown: boolean) => void): (() => void) => {
    const handler = (_event: unknown, shown: unknown): void => listener(shown === true);
    ipcRenderer.on(WINDOW_SHOWN_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(WINDOW_SHOWN_CHANNEL, handler);
    };
  },
  /**
   * `aftermath://` links (UI v3 P8e): calls `listener` with each link the main hands this window
   * (an invite link's token, or that an unsupported link came), the one waiting now included;
   * returns its remover. This Mac's own window only.
   */
  ...(remote === undefined
    ? {
        onAppLink: (listener: (event: AppLinkEvent) => void): (() => void) => {
          let live = true;
          const take = (): void => {
            // Before the main installs its handler (a window still opening) this fails; the main
            // says "ready" once it has, and the link is taken then.
            ipcRenderer.invoke(APP_LINK_TAKE_CHANNEL).then(
              (event: unknown) => {
                const checked = checkedAppLink(event);
                if (live && checked !== null) listener(checked);
              },
              () => undefined,
            );
          };
          const handler = (): void => take();
          ipcRenderer.on(APP_LINK_READY_CHANNEL, handler);
          take();
          return () => {
            live = false;
            ipcRenderer.removeListener(APP_LINK_READY_CHANNEL, handler);
          };
        },
      }
    : {}),
  /**
   * The browser pane (spec 2026-12-07): the chat's browser view, drawn by the main over the Browser
   * tab's placeholder at `rect` (window CSS px). This Mac's own window only: a host's window has none.
   */
  ...(remote === undefined
    ? {
        browser: {
          show: (chatKey: string, tabId: string, projectId: string, rect: BrowserRect): void =>
            ipcRenderer.send(BROWSER_SHOW_CHANNEL, { chatKey, tabId, projectId, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }),
          hide: (chatKey: string, tabId: string): void => ipcRenderer.send(BROWSER_HIDE_CHANNEL, { chatKey, tabId }),
          navigate: (chatKey: string, tabId: string, projectId: string, url: string): Promise<boolean> =>
            ipcRenderer.invoke(BROWSER_NAVIGATE_CHANNEL, { chatKey, tabId, projectId, url }),
          action: (chatKey: string, tabId: string, action: BrowserAction): void => ipcRenderer.send(BROWSER_ACTION_CHANNEL, { chatKey, tabId, action }),
          close: (chatKey: string, tabId: string): void => ipcRenderer.send(BROWSER_CLOSE_CHANNEL, { chatKey, tabId }),
          rekey: (from: string, to: string): void => ipcRenderer.send(BROWSER_REKEY_CHANNEL, { from, to }),
          revealDownload: (id: string): void => ipcRenderer.send(BROWSER_REVEAL_DOWNLOAD_CHANNEL, { id }),
          state: (chatKey: string, tabId: string): Promise<BrowserState | null> => ipcRenderer.invoke(BROWSER_STATE_CHANNEL, { chatKey, tabId }),
          tabs: (chatKey: string, tabs: readonly BrowserTabHint[], active: string | null, cap: number): void =>
            ipcRenderer.send(BROWSER_TABS_CHANNEL, {
              chatKey,
              tabs: tabs.map((t) => ({ id: t.id, ...(t.url === undefined ? {} : { url: t.url }), ...(t.title === undefined ? {} : { title: t.title }) })),
              active,
              cap,
            }),
          pick: (chatKey: string, tabId: string, on: boolean, says: string | null): void => ipcRenderer.send(BROWSER_PICK_CHANNEL, { chatKey, tabId, on, says }),
          keepPicks: (chatKey: string, tabId: string, ids: readonly string[], mark: string | null): void =>
            ipcRenderer.send(BROWSER_KEEP_PICKS_CHANNEL, { chatKey, tabId, ids: [...ids], mark }),
          region: (chatKey: string, tabId: string, rect: BrowserRect): Promise<string | null> =>
            ipcRenderer.invoke(BROWSER_REGION_CHANNEL, { chatKey, tabId, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }),
          pill: (chatKey: string, tabId: string, text: string | null, button: string): void => ipcRenderer.send(BROWSER_PILL_CHANNEL, { chatKey, tabId, text, button }),
          onEvent: (listener: (event: BrowserEvent) => void): (() => void) => {
            const handler = (_event: unknown, payload: BrowserEvent): void => listener(payload);
            ipcRenderer.on(BROWSER_EVENT_CHANNEL, handler);
            return () => {
              ipcRenderer.removeListener(BROWSER_EVENT_CHANNEL, handler);
            };
          },
        },
        ...(mac ? { chromeImport } : {}),
      }
    : {}),
  ...(remote !== undefined
    ? {
        showRemoteNotification: (payload: {
          readonly notificationId: string;
          readonly title: string;
          readonly body: string;
          readonly silent: boolean;
          readonly projectId: string | null;
          readonly threadId: string | null;
          readonly cardId: string | null;
        }): void => ipcRenderer.send(REMOTE_NOTIFY_CHANNEL, payload),
        onRemoteNotificationClick: (
          listener: (target: { readonly projectId: string; readonly threadId: string; readonly cardId: string | null }) => void,
        ): (() => void) => {
          const handler = (_event: unknown, payload: unknown): void => {
            if (typeof payload !== "object" || payload === null) return;
            const raw = payload as Record<string, unknown>;
            if (typeof raw.projectId !== "string" || typeof raw.threadId !== "string") return;
            listener({
              projectId: raw.projectId,
              threadId: raw.threadId,
              cardId: typeof raw.cardId === "string" ? raw.cardId : null,
            });
          };
          ipcRenderer.on(REMOTE_NOTIFY_CLICK_CHANNEL, handler);
          return () => {
            ipcRenderer.removeListener(REMOTE_NOTIFY_CLICK_CHANNEL, handler);
          };
        },
      }
    : {}),
  ...(mac ? speech : {}),
});
