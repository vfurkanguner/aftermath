import { contextBridge, ipcRenderer } from "electron";
import {
  BROWSER_ACTION_CHANNEL,
  BROWSER_CLOSE_CHANNEL,
  BROWSER_EVENT_CHANNEL,
  BROWSER_HIDE_CHANNEL,
  BROWSER_NAVIGATE_CHANNEL,
  BROWSER_REKEY_CHANNEL,
  BROWSER_SHOW_CHANNEL,
  BROWSER_STATE_CHANNEL,
  BROWSER_TABS_CHANNEL,
  type BrowserAction,
  type BrowserEvent,
  type BrowserRect,
  type BrowserState,
  type BrowserTabHint,
  CONFIG_CHANNEL,
  DICTATION_AUDIO_CHANNEL,
  DICTATION_CANCEL_CHANNEL,
  DICTATION_EVENT_CHANNEL,
  DICTATION_PREPARE_CHANNEL,
  DICTATION_START_CHANNEL,
  DICTATION_STOP_CHANNEL,
  type DictationEvent,
  type DictationReadiness,
  APPLE_CLIENT_CONFIGURED_CHANNEL,
  EMAIL_SENDER_CONFIGURED_CHANNEL,
  GOOGLE_CLIENT_CONFIGURED_CHANNEL,
  MENU_COMMAND_CHANNEL,
  OPEN_AUTH_URL_CHANNEL,
  OPEN_REMOTE_WINDOW_CHANNEL,
  PICK_FOLDER_CHANNEL,
  COMPUTER_PERMISSIONS_CHANNEL,
  type ComputerPermissions,
  OPEN_PRIVACY_PANE_CHANNEL,
  WINDOW_BACKGROUND_CHANNEL,
  type RendererConfig,
  SET_APPLE_CLIENT_CHANNEL,
  SET_EMAIL_SENDER_CHANNEL,
  SET_GOOGLE_CLIENT_CHANNEL,
  WINDOW_SHOWN_CHANNEL,
  WINDOW_SHOWN_QUERY_CHANNEL,
} from "./ipc.js";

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

// Whether the window can be seen: asked once now, then kept by every event, so a view that
// mounts later (a boot that lands under a minimised window) reads the real value.
let windowShown = ipcRenderer.sendSync(WINDOW_SHOWN_QUERY_CHANNEL) !== false;
ipcRenderer.on(WINDOW_SHOWN_CHANNEL, (_event: unknown, shown: unknown) => {
  windowShown = shown === true;
});

// A separate global so `window.aftermath` keeps exactly `serverUrl` and `token`.
contextBridge.exposeInMainWorld("aftermathShell", {
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke(PICK_FOLDER_CHANNEL),
  /** Settings → Computer use: Screen Recording and Accessibility now; `ask` asks macOS for what is missing. */
  computerPermissions: (ask: boolean): Promise<ComputerPermissions> => ipcRenderer.invoke(COMPUTER_PERMISSIONS_CHANNEL, ask === true),
  /** Settings → Computer use: System Settings at that privacy pane. */
  openPrivacyPane: (pane: "screen" | "accessibility"): void => ipcRenderer.send(OPEN_PRIVACY_PANE_CHANNEL, pane),
  /** The theme's background, so the window (and the next one) opens in it. */
  setWindowBackground: (color: string): void => ipcRenderer.send(WINDOW_BACKGROUND_CHANNEL, color),
  /** Settings → Sign-in: the main keeps the client in the Keychain; the renderer never reads it back. */
  setGoogleClient: (v: { clientId: string; clientSecret: string } | null): Promise<void> =>
    ipcRenderer.invoke(SET_GOOGLE_CLIENT_CHANNEL, v),
  googleClientConfigured: (): Promise<boolean> => ipcRenderer.invoke(GOOGLE_CLIENT_CONFIGURED_CHANNEL),
  /** Settings → Sign-in → Apple / Email: kept in the Keychain; the renderer never reads them back. */
  setAppleClient: (v: { servicesId: string; teamId: string; keyId: string; privateKey: string; returnUrl: string } | null): Promise<void> =>
    ipcRenderer.invoke(SET_APPLE_CLIENT_CHANNEL, v),
  appleClientConfigured: (): Promise<boolean> => ipcRenderer.invoke(APPLE_CLIENT_CONFIGURED_CHANNEL),
  setEmailSender: (v: { accountId: string; apiToken: string; from: string } | null): Promise<void> => ipcRenderer.invoke(SET_EMAIL_SENDER_CHANNEL, v),
  emailSenderConfigured: (): Promise<boolean> => ipcRenderer.invoke(EMAIL_SENDER_CONFIGURED_CHANNEL),
  /** Sign-in: opens the server's own `/auth/…` URL in the system browser; `false` when refused. */
  openAuthUrl: (url: string): Promise<boolean> => ipcRenderer.invoke(OPEN_AUTH_URL_CHANNEL, url),
  /** Whether the window can be seen right now. */
  windowShown: (): boolean => windowShown,
  /** Settings → Other Macs → Connect: opens (or focuses) the paired host's window; `false` when refused. */
  openRemoteWindow: (hostId: string): Promise<boolean> => ipcRenderer.invoke(OPEN_REMOTE_WINDOW_CHANNEL, { hostId }),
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
          state: (chatKey: string, tabId: string): Promise<BrowserState | null> => ipcRenderer.invoke(BROWSER_STATE_CHANNEL, { chatKey, tabId }),
          tabs: (chatKey: string, tabs: readonly BrowserTabHint[], active: string | null, cap: number): void =>
            ipcRenderer.send(BROWSER_TABS_CHANNEL, {
              chatKey,
              tabs: tabs.map((t) => ({ id: t.id, ...(t.url === undefined ? {} : { url: t.url }), ...(t.title === undefined ? {} : { title: t.title }) })),
              active,
              cap,
            }),
          onEvent: (listener: (event: BrowserEvent) => void): (() => void) => {
            const handler = (_event: unknown, payload: BrowserEvent): void => listener(payload);
            ipcRenderer.on(BROWSER_EVENT_CHANNEL, handler);
            return () => {
              ipcRenderer.removeListener(BROWSER_EVENT_CHANNEL, handler);
            };
          },
        },
      }
    : {}),
  /**
   * Dictation in the composer: the on-device recogniser, fed the microphone's samples by the
   * renderer. `prepare` first (it asks macOS for the microphone the first time), then one dictation
   * at a time by its id; `onDictation` hears this window's dictations only and returns its remover.
   */
  dictation: {
    /** `{ microphone: false }`: the recogniser only, no microphone prompt (Settings' language list). */
    prepare: (options?: { microphone?: boolean }): Promise<DictationReadiness> =>
      ipcRenderer.invoke(DICTATION_PREPARE_CHANNEL, { microphone: options?.microphone !== false }),
    start: (id: string, locale: string, words: readonly string[]): void =>
      ipcRenderer.send(DICTATION_START_CHANNEL, { id, locale, words: [...words] }),
    audio: (id: string, pcm: Uint8Array): void => ipcRenderer.send(DICTATION_AUDIO_CHANNEL, { id, pcm }),
    stop: (id: string): void => ipcRenderer.send(DICTATION_STOP_CHANNEL, { id }),
    cancel: (id: string): void => ipcRenderer.send(DICTATION_CANCEL_CHANNEL, { id }),
    onEvent: (listener: (event: DictationEvent) => void): (() => void) => {
      const handler = (_event: unknown, payload: DictationEvent): void => listener(payload);
      ipcRenderer.on(DICTATION_EVENT_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(DICTATION_EVENT_CHANNEL, handler);
      };
    },
  },
});
