import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LINK_COPY, pairingCopy, RPC_PATH } from "@aftermath/contracts";
import { app, BrowserWindow, dialog, shell } from "electron";
import { pinKeepAwake } from "./keep-awake.js";
import { trafficLightPosition } from "./traffic-lights.js";
import {
  CONFIG_CHANNEL,
  OPEN_PRIVACY_PANE_CHANNEL,
  PICK_FOLDER_CHANNEL,
  WINDOW_BACKGROUND_CHANNEL,
  type RemoteWindowConfig,
  type RendererConfig,
  WINDOW_SHOWN_CHANNEL,
  WINDOW_SHOWN_QUERY_CHANNEL,
} from "./ipc.js";
import { diagnosticsEnabled, type ServerEndpoint } from "./server-process.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** System Settings' privacy panes where "Aftermath Computer Use" is listed (fixed URLs; nothing from the renderer is opened). */
const PRIVACY_PANES = {
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
} as const;

const BACKGROUND = "#0d0d0d";
/** The last theme background the renderer reported, kept beside the profile's Electron data. */
const BACKGROUND_FILE = "window-background";
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const backgroundFile = (): string => path.join(app.getPath("userData"), BACKGROUND_FILE);
let cachedBackground: string | null = null;
let bgWritePending = false;
let bgWriting = false;
const persistBackground = (): void => {
  if (bgWriting) {
    bgWritePending = true;
    return;
  }
  bgWriting = true;
  const target = cachedBackground;
  if (target === null) {
    bgWriting = false;
    return;
  }
  void writeFile(backgroundFile(), target, { mode: 0o600 })
    .catch(() => undefined)
    .finally(() => {
      bgWriting = false;
      if (bgWritePending) {
        bgWritePending = false;
        persistBackground();
      }
    });
};
/** The saved theme background, else the default dark one; never anything but `#rrggbb`. Cached in memory. */
const savedBackground = (): string => {
  if (cachedBackground !== null) return cachedBackground;
  try {
    const value = readFileSync(backgroundFile(), "utf8").trim();
    cachedBackground = HEX_COLOR.test(value) ? value : BACKGROUND;
  } catch {
    cachedBackground = BACKGROUND;
  }
  return cachedBackground;
};
const WIDTH = 1440;
const HEIGHT = 900;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;
const WEB_INDEX = path.resolve(here, "../../web/dist/index.html");
export const BOOT_FAILED_TITLE = "Server failed to start";
/** A host's window's own session partition (persisted, one per host). */
const REMOTE_PARTITION_PREFIX = "persist:remote-";
export const STOPPED_TITLE = "Server stopped";
const WEB_LINK_PROTOCOLS = ["http:", "https:"];

const isWebLink = (url: string): boolean => {
  try {
    return WEB_LINK_PROTOCOLS.includes(new URL(url).protocol);
  } catch {
    return false;
  }
};
const NO_CONFIG: RendererConfig = { serverUrl: "", token: "", diagnostics: false };

const errorPage = (title: string, message: string): string => {
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>body{background:${BACKGROUND};color:#ececec;font:14px -apple-system,system-ui,sans-serif;padding:64px}
h1{font-size:18px}pre{color:#ef4444;white-space:pre-wrap}</style></head>
<body><h1>${escape(title)}</h1><pre>${escape(message)}</pre></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/** Replaces whatever the window shows with an error page. */
export const showError = async (win: BrowserWindow, title: string, message: string) => {
  console.error(`[desktop] showing error page: ${title}`);
  await win.loadURL(errorPage(title, message));
};

/**
 * E2E runs: the window is never shown or focused, so test runs never take over the owner's
 * screen. A packaged app ignores the variable.
 */
export const e2eHidden = (): boolean =>
  !app.isPackaged && process.env.AFTERMATH_E2E_HIDDEN === "1";

/** Calls `onChange` whenever the window's focus or visibility may have changed. */
export const watchWindowState = (win: BrowserWindow, onChange: () => void): void => {
  win.on("focus", onChange);
  win.on("blur", onChange);
  win.on("show", onChange);
  win.on("hide", onChange);
  win.on("minimize", onChange);
  win.on("restore", onChange);
};

let appSuspensionBlocked = false;

/** Dev-only override; a packaged app always loads its own build. */
const rendererUrl = (): string | undefined =>
  app.isPackaged ? undefined : process.env.AFTERMATH_RENDERER_URL || undefined;

/**
 * Whether `url` is the app's own page (the dev renderer's origin, or the built index): the same
 * rule as the window's navigation guard, for IPC handlers installed outside this module.
 */
export const isAppPage = (url: string): boolean => {
  const devUrl = rendererUrl();
  if (!devUrl) return url === pathToFileURL(WEB_INDEX).href;
  try {
    return new URL(url).origin === new URL(devUrl).origin;
  } catch {
    return false; // fail closed on anything unparseable
  }
};

export interface ShellWindowHandle {
  readonly win: BrowserWindow;
  /** Binds the server endpoint (or boot error) and loads the app page or error page. */
  readonly load: (server: ServerEndpoint | { error: string }) => Promise<BrowserWindow>;
}

/**
 * Creates the BrowserWindow and wires its IPC/security guards immediately so Chromium initialization
 * can overlap with server startup (`main.ts`). Call `load(server)` once the server is ready (or failed).
 */
export const createShellWindow = (
  /** A paired host's window (remote access): titled with the host's name; its renderer learns only `{ hostId, hostName }`. */
  remote?: RemoteWindowConfig,
): ShellWindowHandle => {
  const hidden = e2eHidden();
  // Keeping the Mac awake is the server's call (Settings › Power, `keep-awake`), except for a
  // hidden test app: held for the run, as it also keeps App Nap off (perf runs measure it).
  if (hidden && !appSuspensionBlocked) {
    pinKeepAwake();
    appSuspensionBlocked = true;
  }
  const win = new BrowserWindow({
    // Hidden test windows still paint, so screenshots show real content.
    ...(hidden ? { show: false, paintWhenInitiallyHidden: true } : {}),
    width: WIDTH,
    height: HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: savedBackground(),
    titleBarStyle: "hiddenInset",
    // Inside the sidebar card's top-left corner, centred in its top row (traffic-lights.ts).
    trafficLightPosition: trafficLightPosition(),
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The shipped app has no devtools at all: no shortcut, menu item or stray
      // `openDevTools()` can open them.
      devTools: !app.isPackaged,
      // A host's window keeps its storage, cookies and cache apart from this Mac's own window.
      ...(remote === undefined ? {} : { partition: `${REMOTE_PARTITION_PREFIX}${remote.hostId}` }),
      ...(hidden ? { backgroundThrottling: false } : {}),
    },
  });
  // Nothing the renderer does may open a window or leave the app's own page, and
  // denied URLs are never handed to the external browser.
  const devUrl = rendererUrl();
  // One rule for the navigation guard and every IPC handler (`isAppPage`).
  const isAllowed = isAppPage;
  let config: RendererConfig = NO_CONFIG;
  if (remote !== undefined) {
    // The page's own <title> never replaces the host's name.
    win.setTitle(pairingCopy(LINK_COPY.windowTitle, { hostName: remote.hostName }));
    win.on("page-title-updated", (event) => event.preventDefault());
  }
  // The renderer learns when the window cannot be seen (a minimise or hide), so the Device tab
  // stops its stream; a hidden E2E window counts as shown until one of these events fires.
  let shownNow = hidden ? !win.isMinimized() : win.isVisible() && !win.isMinimized();
  // The preload asks for the endpoint synchronously; only this window's main frame,
  // showing the app's own page, gets it (never the error page or any other URL;
  // webContents.ipc never sees other windows' messages). Bundles `windowShown` to avoid a second
  // synchronous IPC round-trip during preload.
  win.webContents.ipc.on(CONFIG_CHANNEL, (event) => {
    const frame = event.senderFrame;
    const ownPage = frame !== null && frame.parent === null && isAllowed(frame.url);
    event.returnValue = ownPage ? { ...config, windowShown: shownNow } : { ...NO_CONFIG, windowShown: shownNow };
  });
  win.webContents.ipc.on(WINDOW_BACKGROUND_CHANNEL, (event, color: unknown) => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAllowed(frame.url)) return;
    if (typeof color !== "string" || !HEX_COLOR.test(color)) return;
    win.setBackgroundColor(color);
    if (color === savedBackground()) return;
    cachedBackground = color;
    persistBackground();
  });
  // `dialog.showOpenDialog` is looked up at call time: E2E replaces it in the main process.
  win.webContents.ipc.handle(PICK_FOLDER_CHANNEL, async (event): Promise<string | null> => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAllowed(frame.url)) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // Computer use (decision 2026-12-12): Aftermath never asks for Screen Recording or Accessibility
  // (everything it starts would inherit them); "Aftermath Computer Use" asks for itself. This only
  // opens System Settings at the pane where the owner finds that app.
  win.webContents.ipc.on(OPEN_PRIVACY_PANE_CHANNEL, (event, pane: unknown) => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAllowed(frame.url)) return;
    const url = PRIVACY_PANES[pane === "accessibility" ? "accessibility" : "screen"];
    void shell.openExternal(url).catch(() => undefined);
  });
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (!isAllowed(url)) event.preventDefault();
  };
  // No app window ever opens. A web link (Streamdown's link dialog calls window.open) goes
  // to the OS browser, so the app itself makes no network call; every other scheme is dropped.
  // `shell.openExternal` is looked up at call time: E2E replaces it in the main process.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event) => guard(event, event.url));
  win.webContents.on("will-redirect", (event) => guard(event, event.url));
  win.webContents.ipc.on(WINDOW_SHOWN_QUERY_CHANNEL, (event) => {
    event.returnValue = shownNow;
  });
  const tellShown = (shown: boolean) => (): void => {
    shownNow = shown;
    if (!win.isDestroyed()) win.webContents.send(WINDOW_SHOWN_CHANNEL, shown);
  };
  win.on("minimize", tellShown(false));
  win.on("hide", tellShown(false));
  win.on("restore", tellShown(true));
  win.on("show", tellShown(true));

  const load = async (server: ServerEndpoint | { error: string }): Promise<BrowserWindow> => {
    if (win.isDestroyed()) return win;
    const failure = "error" in server ? server.error : undefined;
    const endpoint = "error" in server ? undefined : server;
    config = endpoint
      ? {
          serverUrl: `ws://127.0.0.1:${endpoint.port}${RPC_PATH}`,
          // A host's window gets its own token, scoped to that host (remote access fix round 1, I4).
          token: remote === undefined ? endpoint.token : remote.token,
          diagnostics: diagnosticsEnabled(),
          ...(remote === undefined ? {} : { remote: { hostId: remote.hostId, hostName: remote.hostName } }),
        }
      : NO_CONFIG;
    if (failure !== undefined) {
      await showError(win, BOOT_FAILED_TITLE, failure);
      return win;
    }
    if (devUrl) await win.loadURL(devUrl);
    else await win.loadFile(WEB_INDEX);
    return win;
  };

  return { win, load };
};

/** Opens the window. On `{ error }` the server failed to boot: the error page is shown instead. */
export const openWindow = async (
  server: ServerEndpoint | { error: string },
  /** A paired host's window (remote access): titled with the host's name; its renderer learns only `{ hostId, hostName }`. */
  remote?: RemoteWindowConfig,
): Promise<BrowserWindow> => createShellWindow(remote).load(server);
