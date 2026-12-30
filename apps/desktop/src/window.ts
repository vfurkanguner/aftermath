import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LINK_COPY, pairingCopy, RPC_PATH } from "@aftermath/contracts";
import { app, BrowserWindow, dialog, shell } from "electron";
import { pinKeepAwake } from "./keep-awake.js";
import { IS_MAC } from "./os.js";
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
import { setupPageHtml } from "./setup-page.js";
import type { SetupPage } from "./wsl-setup.js";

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
/** Whether `color` is a light background, so what stands on it is dark. */
const isLight = (color: string): boolean => {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16)) as [number, number, number];
  return r * 0.299 + g * 0.587 + b * 0.114 > 140;
};

/** The height of the page's own top row (`app.tsx`), which the system's window buttons stand in. */
const WINDOW_BUTTONS_HEIGHT = 32;
/** Linux and Windows: minimise, maximise and close, drawn by the system over the page's top right corner. */
const windowButtons = (background: string) => ({ color: "#00000000", symbolColor: isLight(background) ? "#1a1a1a" : "#f2f2f2", height: WINDOW_BUTTONS_HEIGHT });
/** Linux takes a window's icon from here; the packaged app carries it beside the asar. */
const WINDOW_ICON = app.isPackaged ? path.join(process.resourcesPath, "icon.png") : path.resolve(here, "../build/icon.png");
/** The icon set's bug (Phosphor), as the page below carries no icons. */
const BUG_PATH =
  "M144,92a12,12,0,1,1,12,12A12,12,0,0,1,144,92ZM100,80a12,12,0,1,0,12,12A12,12,0,0,0,100,80Zm116,64A87.76,87.76,0,0,1,213,167l22.24,9.72A8,8,0,0,1,232,192a7.89,7.89,0,0,1-3.2-.67L207.38,182a88,88,0,0,1-158.76,0L27.2,191.33A7.89,7.89,0,0,1,24,192a8,8,0,0,1-3.2-15.33L43,167A87.76,87.76,0,0,1,40,144v-8H16a8,8,0,0,1,0-16H40v-8a87.76,87.76,0,0,1,3-23L20.8,79.33a8,8,0,1,1,6.4-14.66L48.62,74a88,88,0,0,1,158.76,0l21.42-9.36a8,8,0,0,1,6.4,14.66L213,89.05a87.76,87.76,0,0,1,3,23v8h24a8,8,0,0,1,0,16H216ZM56,120H200v-8a72,72,0,0,0-144,0Zm64,95.54V136H56v8A72.08,72.08,0,0,0,120,215.54ZM200,144v-8H136v79.54A72.08,72.08,0,0,0,200,144Z";
const WIDTH = 1440;
const HEIGHT = 900;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;
const WEB_INDEX = path.resolve(here, "../../web/dist/index.html");
/** A host's window's own session partition (persisted, one per host). */
const REMOTE_PARTITION_PREFIX = "persist:remote-";
const WEB_LINK_PROTOCOLS = ["http:", "https:"];

const isWebLink = (url: string): boolean => {
  try {
    return WEB_LINK_PROTOCOLS.includes(new URL(url).protocol);
  } catch {
    return false;
  }
};
const NO_CONFIG: RendererConfig = { serverUrl: "", token: "", diagnostics: false };

export const ENGINE_STOPPED_TITLE = "Aftermath’s engine stopped";
export const ENGINE_NOT_STARTED_TITLE = "Aftermath’s engine didn’t start";
/** Where the engine page's two buttons lead: never loaded, the navigation guard takes them as commands. */
const ENGINE_ACTION_URL = "https://engine.aftermath.invalid/";
export type EngineAction = "restart" | "log";
/** The buttons of Windows' setup pages (`setup-page.ts`), taken the same way. */
const SETUP_ACTIONS: ReadonlySet<string> = new Set(["setup", "restart-pc", "later", "retry"]);

/**
 * The page a window shows while its server is down for good (it stopped, or never started). A plain
 * document of its own, as the app's page needs that server; on the owner's theme background.
 */
const enginePage = (state: { readonly restarting?: boolean; readonly bootFailure?: string }): string => {
  const { restarting = false, bootFailure } = state;
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const background = savedBackground();
  const text = isLight(background) ? "#1a1a1a" : "#f2f2f2";
  const mix = (share: number) => `color-mix(in srgb,${text} ${share}%,transparent)`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aftermath</title>
<style>*{box-sizing:border-box}body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;background:${background};color:${text};font:13.5px/20px Inter,-apple-system,system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
.mark{display:flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:14px;border:1px solid ${mix(8)};background:${mix(6)}}
h1{margin:18px 0 0;font-size:18px;line-height:24px;font-weight:650}p{margin:6px 0 0;max-width:380px;color:${mix(64)}}
nav{display:flex;gap:8px;margin-top:22px}a{-webkit-app-region:no-drag;display:inline-flex;align-items:center;height:34px;padding:0 14px;border-radius:7px;font-size:12.5px;font-weight:500;color:${text};background:${mix(6)};text-decoration:none}
pre{margin:14px 0 0;max-width:560px;max-height:120px;overflow:auto;font:12px/18px ui-monospace,Menlo,monospace;color:${mix(64)};white-space:pre-wrap;user-select:text;-webkit-app-region:no-drag}
a.main{background:${text};color:${background}}a:focus-visible{outline:2px solid ${mix(50)};outline-offset:2px}a[aria-disabled]{pointer-events:none;opacity:.5}</style></head>
<body role="alertdialog" aria-labelledby="t" aria-describedby="d"><span class="mark" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 256 256" fill="currentColor"><path d="${BUG_PATH}"/></svg></span>
<h1 id="t">${bootFailure === undefined ? ENGINE_STOPPED_TITLE : ENGINE_NOT_STARTED_TITLE}</h1><p id="d">${bootFailure === undefined ? "Your files and threads are saved. Restarting takes a few seconds and running work continues." : "Your files and threads are saved."}</p>${bootFailure === undefined ? "" : `<pre>${escape(bootFailure)}</pre>`}
<nav><a href="${ENGINE_ACTION_URL}log">Show log</a><a class="main" href="${ENGINE_ACTION_URL}restart"${restarting ? ' aria-disabled="true"' : ""}>${restarting ? "Restarting…" : "Restart engine"}</a></nav></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
};

/** What the engine page's buttons do (`main.ts` owns the server). */
let onEngineAction: ((action: EngineAction) => void) | undefined;
export const installEngineActions = (run: (action: EngineAction) => void): void => {
  onEngineAction = run;
};

/** Windows, first start: what is being set up, in place of the app. */
export const showSetupPage = async (win: BrowserWindow, page: SetupPage): Promise<void> => {
  const background = savedBackground();
  const html = setupPageHtml(page, { background, text: isLight(background) ? "#1a1a1a" : "#f2f2f2" }, ENGINE_ACTION_URL);
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
};
let onSetupAction: ((action: string) => void) | undefined;
/** The next button pressed on a setup page; null when the window is closed instead. */
export const nextPageAction = (win: BrowserWindow): Promise<string | null> =>
  new Promise((resolve) => {
    const closed = (): void => done(null);
    const done = (action: string | null): void => {
      onSetupAction = undefined;
      if (!win.isDestroyed()) win.off("closed", closed);
      resolve(action);
    };
    if (win.isDestroyed()) return done(null);
    win.once("closed", closed);
    onSetupAction = done;
  });

/** Replaces whatever the window shows with the "engine stopped" page; the reason goes to the log only. */
export const showEngineStopped = async (win: BrowserWindow, reason: string) => {
  console.error(`[desktop] showing the engine page: ${reason}`);
  await win.loadURL(enginePage({}));
};
/** The server never started: the page names why, as no log may hold it yet. */
export const showEngineNotStarted = async (win: BrowserWindow, reason: string) => {
  console.error(`[desktop] showing the engine page: ${reason}`);
  await win.loadURL(enginePage({ bootFailure: reason }));
};
export const showEngineRestarting = (win: BrowserWindow): Promise<void> => win.loadURL(enginePage({ restarting: true }));

/** Windows: the server names folders as Linux does, not as the picker returns them. */
interface FolderPicker {
  readonly start: () => string | undefined;
  readonly picked: (win: BrowserWindow, path: string) => Promise<string | null>;
}
let folderPicker: FolderPicker | undefined;
export const installFolderPicker = (picker: FolderPicker): void => {
  folderPicker = picker;
};

/** Each window's own `load`, so a window that showed the engine page can load the app again. */
const loaders = new WeakMap<BrowserWindow, ShellWindowHandle["load"]>();
export const reloadWindow = async (win: BrowserWindow, server: ServerEndpoint): Promise<void> => {
  await loaders.get(win)?.(server);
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
    ...(IS_MAC
      ? // Inside the sidebar card's top-left corner, centred in its top row (traffic-lights.ts).
        { titleBarStyle: "hiddenInset" as const, trafficLightPosition: trafficLightPosition() }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: windowButtons(savedBackground()), autoHideMenuBar: true, icon: WINDOW_ICON }),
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
    if (!IS_MAC) win.setTitleBarOverlay(windowButtons(color));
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
      ...(folderPicker?.start() === undefined ? {} : { defaultPath: folderPicker.start() as string }),
    });
    const picked = result.canceled ? undefined : result.filePaths[0];
    if (picked === undefined) return null;
    return folderPicker === undefined ? picked : folderPicker.picked(win, picked);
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
    if (isAllowed(url)) return;
    event.preventDefault();
    if (!url.startsWith(ENGINE_ACTION_URL) || !win.webContents.getURL().startsWith("data:text/html")) return;
    const action = url.slice(ENGINE_ACTION_URL.length);
    if (action === "restart" || action === "log") onEngineAction?.(action);
    else if (SETUP_ACTIONS.has(action)) onSetupAction?.(action);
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
      await showEngineNotStarted(win, failure);
      return win;
    }
    if (devUrl) await win.loadURL(devUrl);
    else await win.loadFile(WEB_INDEX);
    return win;
  };

  loaders.set(win, load);
  return { win, load };
};

/** Opens the window. On `{ error }` the server failed to boot: the error page is shown instead. */
export const openWindow = async (
  server: ServerEndpoint | { error: string },
  /** A paired host's window (remote access): titled with the host's name; its renderer learns only `{ hostId, hostName }`. */
  remote?: RemoteWindowConfig,
): Promise<BrowserWindow> => createShellWindow(remote).load(server);
