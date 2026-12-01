import { contextBridge, ipcRenderer } from "electron";
import {
  CONFIG_CHANNEL,
  GOOGLE_CLIENT_CONFIGURED_CHANNEL,
  OPEN_AUTH_URL_CHANNEL,
  OPEN_REMOTE_WINDOW_CHANNEL,
  PICK_FOLDER_CHANNEL,
  type RendererConfig,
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
  /** Settings → Sign-in: the main keeps the client in the Keychain; the renderer never reads it back. */
  setGoogleClient: (v: { clientId: string; clientSecret: string } | null): Promise<void> =>
    ipcRenderer.invoke(SET_GOOGLE_CLIENT_CHANNEL, v),
  googleClientConfigured: (): Promise<boolean> => ipcRenderer.invoke(GOOGLE_CLIENT_CONFIGURED_CHANNEL),
  /** Sign-in: opens the server's own `/auth/…` URL in the system browser; `false` when refused. */
  openAuthUrl: (url: string): Promise<boolean> => ipcRenderer.invoke(OPEN_AUTH_URL_CHANNEL, url),
  /** Whether the window can be seen right now. */
  windowShown: (): boolean => windowShown,
  /** Settings → Other Macs → Connect: opens (or focuses) the paired host's window; `false` when refused. */
  openRemoteWindow: (hostId: string): Promise<boolean> => ipcRenderer.invoke(OPEN_REMOTE_WINDOW_CHANNEL, { hostId }),
  /** Calls `listener` with whether the window can be seen, on every minimise/hide/restore/show; returns its remover. */
  onWindowShown: (listener: (shown: boolean) => void): (() => void) => {
    const handler = (_event: unknown, shown: unknown): void => listener(shown === true);
    ipcRenderer.on(WINDOW_SHOWN_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(WINDOW_SHOWN_CHANNEL, handler);
    };
  },
});
