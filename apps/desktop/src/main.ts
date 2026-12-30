// First import: in E2E hidden mode it installs the crash and dialog guards while it is evaluated,
// before any module below (bundled dependencies included) runs, so an import-time throw is caught.
import { captureAuthUrl, installE2eGuards } from "./e2e-guards.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, type BrowserWindow, powerMonitor, session, shell } from "electron";
import type { SERVER_TO_SHELL } from "@aftermath/contracts";
import { superviseServer, type SupervisedServer } from "./server-process.js";
import { installAppMenu } from "./menu.js";
import { resolveProfile } from "./profile.js";
import { drawPage, printPage } from "./print.js";
import { announceWindowState, installNotifier } from "./notify.js";
import { IS_WINDOWS } from "./os.js";
import { linuxLogDir, pickedInLinux, pickerStart, windowsLinux } from "./windows-linux.js";
import { SetupLeft } from "./wsl-setup.js";
import { createShellWindow, e2eHidden, isAppPage, installEngineActions, installFolderPicker, openWindow, reloadWindow, showEngineNotStarted, showEngineRestarting, showEngineStopped, watchWindowState } from "./window.js";
import { APP_LINK_READY_CHANNEL, APP_LINK_TAKE_CHANNEL, OPEN_AUTH_URL_CHANNEL, OPEN_LOCAL_NETWORK_SETTINGS_CHANNEL, OPEN_MAIL_APP_CHANNEL, OPEN_REMOTE_WINDOW_CHANNEL, REMOTE_NOTIFY_CHANNEL, REMOTE_NOTIFY_CLICK_CHANNEL, SHOW_MAIN_WINDOW_CHANNEL } from "./ipc.js";
import { APP_BUNDLE_ID, appFolders, BROWSER_COPY, LOCAL_NETWORK_SETTINGS_URL, NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX, REMOTE_HOST_ID_PATTERN, REMOTE_PROXY_PREFIX, REMOTE_WINDOW_TOKEN_PARAM, REMOTE_WINDOW_TOKEN_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { resolveAuthUrl } from "./auth-url.js";
import { initKeychain, launchSecrets, writeAccountToken, writeMcpSecrets } from "./keychain.js";
import { installDictationIpc } from "./dictation.js";
import { installSpeechOutIpc } from "./speech-out.js";
import { installBackground } from "./background.js";
import { installPowerEvents } from "./power-events.js";
import { makeRouteAsker, sessionFor } from "./browser/away-session.js";
import { installBrowserIpc } from "./browser/install.js";
import type { BrowserPanes } from "./browser/panes.js";
import { installRenderGuard } from "./browser/render-guard.js";
import { APP_SCHEME, AppLinkInbox, handleAppLink, installAppLinks, linkInArgv, type AppLinkHandlers } from "./app-link.js";
import { installChromeImportIpc } from "./browser/chrome-import/install.js";

// E2E hidden mode: no native alert, dialog or OS hand-off may reach the screen, even on a failure
// path. Already installed by the first import; kept as the explicit, idempotent statement of it.
if (e2eHidden()) installE2eGuards();

// The profile picks the data dir, and Electron's own profile (and with it the single-instance
// lock, session data and crash dumps) moves inside it before anything else runs: no Electron
// default may create `~/Library/Application Support/Aftermath` behind it. Must precede the lock.
const profile = resolveProfile();
// Remote access: the Keychain ciphertexts live in the data dir (`keychain/`).
initKeychain(profile.dataDir);

declare const __AFTERMATH_VERSION__: string;
const APP_VERSION = __AFTERMATH_VERSION__;
// Undocumented but present; keeps app.getVersion() in agreement with the baked-in version.
(app as unknown as { setVersion?: (v: string) => void }).setVersion?.(APP_VERSION);

/** dist/main.js → apps/desktop/build/icon.png (dev only; never in the packaged payload). */
const DEV_DOCK_ICON = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "build", "icon.png");

/** How long quitting waits for the server child to finish its graceful close. */
const SERVER_STOP_GRACE_MS = 2_000;

let server: SupervisedServer | undefined;
let window: BrowserWindow | undefined;
/** Set when the server stopped for good: a window opened later says so. */
let stoppedWith: string | undefined;

const getWindow = (): BrowserWindow | undefined => window;
const windowOpen = (): boolean => window !== undefined && !window.isDestroyed();
const notifier = installNotifier(getWindow, (m) => server?.post(m), () => openMainWindow());
/** AFT-657: the menu bar item, and the app with no window. */
const background = installBackground({
  post: (m) => server?.post(m),
  openMain: () => openMainWindow(),
  notify: (m) => notifier.handle({ type: "notify", ...m }),
});
/** Tells the CURRENT server child whether the window is focused / visible, and whether there is one. */
const sendWindowState = (): void => {
  announceWindowState(getWindow, (m) => server?.post(m));
  server?.post({ type: "window-open", open: windowOpen() });
};

/**
 * Sign-in: whether `raw` is exactly a URL under the app's own server's ceremony prefix,
 * `http://localhost:<port>/auth/…` (no other host spelling, port, scheme, credentials or path).
 */
const AUTH_URL_PREFIX = "/auth/";
const isOwnAuthUrl = (raw: string, port: number): boolean => {
  const prefix = `http://localhost:${port}${AUTH_URL_PREFIX}`;
  if (!raw.startsWith(prefix)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "http:" &&
      url.hostname === "localhost" &&
      url.port === String(port) &&
      url.username === "" &&
      url.password === "" &&
      url.pathname.startsWith(AUTH_URL_PREFIX) &&
      url.href.startsWith(prefix)
    );
  } catch {
    return false;
  }
};

/** Settings → Sign-in for `win`: open the server's own sign-in URL in the system browser. Never logs the URL. */
const installAuthUrlIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(OPEN_AUTH_URL_CHANNEL, async (event, raw: unknown): Promise<boolean> => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return false;
    const port = server?.endpoint.port;
    if (typeof raw !== "string" || port === undefined || !isOwnAuthUrl(raw, port)) return false;
    if (captureAuthUrl(raw)) return true;
    await shell.openExternal(raw);
    return true;
  });
};

/** Remote access: one window per paired host, by host id. */
const remoteWindows = new Map<string, Promise<BrowserWindow | undefined>>();
const windowTokenUrl = (port: number, token: string, hostId: string): URL => {
  const url = new URL(`http://127.0.0.1:${port}${REMOTE_PROXY_PREFIX}/${hostId}${REMOTE_WINDOW_TOKEN_PATH}`);
  url.searchParams.set(TOKEN_QUERY_PARAM, token);
  return url;
};

/**
 * A host's window's own token and the host's name, from this Mac's own server (`GET …/window-token`
 * with the full token); undefined when it holds no pairing with that host. Never a key.
 */
const windowTokenOf = async (port: number, token: string, hostId: string): Promise<{ name: string; token: string } | undefined> => {
  try {
    const res = await fetch(windowTokenUrl(port, token, hostId));
    if (!res.ok) return undefined;
    const body = (await res.json()) as { hostId?: unknown; name?: unknown; token?: unknown };
    return body.hostId === hostId && typeof body.name === "string" && typeof body.token === "string" ? { name: body.name, token: body.token } : undefined;
  } catch {
    return undefined;
  }
};

/** The window closed: its token ends. */
const releaseWindowToken = (port: number, token: string, hostId: string, windowToken: string): void => {
  const url = windowTokenUrl(port, token, hostId);
  url.searchParams.set(REMOTE_WINDOW_TOKEN_PARAM, windowToken);
  void fetch(url, { method: "DELETE" }).catch(() => undefined);
};

/** AFT-636: remote host windows forward owner-scoped notifications to this Mac's notification centre. */
const installRemoteNotifyIpc = (win: BrowserWindow, hostName: string): void => {
  win.webContents.ipc.on(REMOTE_NOTIFY_CHANNEL, (event, payload: unknown) => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return;
    if (typeof payload !== "object" || payload === null) return;
    const raw = payload as Record<string, unknown>;
    if (typeof raw.notificationId !== "string" || typeof raw.title !== "string" || typeof raw.body !== "string") return;
    const prefix = `${hostName}: `;
    const title = (raw.title.startsWith(prefix) ? raw.title : `${prefix}${raw.title}`).slice(0, NOTIFY_TITLE_MAX);
    const body = raw.body.slice(0, NOTIFY_BODY_MAX);
    const silent = raw.silent === true;
    const projectId = typeof raw.projectId === "string" ? raw.projectId : null;
    const threadId = typeof raw.threadId === "string" ? raw.threadId : null;
    const cardId = typeof raw.cardId === "string" ? raw.cardId : null;
    notifier.showRemote(win, { notificationId: raw.notificationId, title, body, silent }, () => {
      if (win.isDestroyed()) return;
      if (projectId !== null && threadId !== null) {
        win.webContents.send(REMOTE_NOTIFY_CLICK_CHANNEL, { projectId, threadId, cardId });
      }
    });
  });
};

/** Settings → Other Macs → Connect in `win`: opens the host's window, or shows the one already open. */
const installRemoteWindowIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(OPEN_REMOTE_WINDOW_CHANNEL, async (event, payload: unknown): Promise<boolean> => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return false;
    const hostId = typeof payload === "object" && payload !== null ? (payload as { hostId?: unknown }).hostId : undefined;
    const endpoint = server?.endpoint;
    if (typeof hostId !== "string" || !REMOTE_HOST_ID_PATTERN.test(hostId) || endpoint === undefined) return false;
    const open = remoteWindows.get(hostId);
    if (open !== undefined) {
      const existing = await open;
      if (existing !== undefined && !existing.isDestroyed()) {
        // A hidden E2E window is never shown or focused.
        if (!e2eHidden()) {
          if (existing.isMinimized()) existing.restore();
          existing.focus();
        }
        return true;
      }
    }
    const opening = (async (): Promise<BrowserWindow | undefined> => {
      const scoped = await windowTokenOf(endpoint.port, endpoint.token, hostId);
      if (scoped === undefined) return undefined;
      const opened = await openWindow(endpoint, { hostId, hostName: scoped.name, token: scoped.token });
      installRemoteNotifyIpc(opened, scoped.name);
      installShowMainWindowIpc(opened);
      opened.on("closed", () => {
        releaseWindowToken(endpoint.port, endpoint.token, hostId, scoped.token);
        if (remoteWindows.get(hostId) === opening) remoteWindows.delete(hostId);
      });
      return opened;
    })();
    remoteWindows.set(hostId, opening);
    const opened = await opening;
    if (opened === undefined) remoteWindows.delete(hostId);
    return opened !== undefined;
  });
};

/** "Open Local Network settings" in `win` (pairing could not reach a Mac; Settings › Remote access). */
const installLocalNetworkSettingsIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(OPEN_LOCAL_NETWORK_SETTINGS_CHANNEL, async (event): Promise<boolean> => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return false;
    await shell.openExternal(LOCAL_NETWORK_SETTINGS_URL);
    return true;
  });
};

/** macOS Mail's URL scheme: opens the app (the default mail app is not asked for). */
const MAIL_APP_URL = "message://";

/** "Open Mail" in `win` (sign-in, "Check your email"). */
const installMailAppIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(OPEN_MAIL_APP_CHANNEL, async (event): Promise<boolean> => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return false;
    return shell.openExternal(MAIL_APP_URL).then(
      () => true,
      () => false,
    );
  });
};

/**
 * `aftermath://` links (UI v3 P8e): the newest one the page has not taken. The page takes it over
 * IPC when it starts and whenever it is told one is waiting, so a link that came before the window
 * (a cold launch) or before the page listened is not lost.
 */
const appLinks = new AppLinkInbox();

/** This Mac's own window: the page takes the waiting link (its own top frame only). */
const installAppLinkIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(APP_LINK_TAKE_CHANNEL, (event) => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return null;
    return appLinks.take();
  });
};

/** A host's window that lost its access: this Mac's own window in front, and "Add another Mac" there when asked. */
const installShowMainWindowIpc = (win: BrowserWindow): void => {
  win.webContents.ipc.handle(SHOW_MAIN_WINDOW_CHANNEL, (event, payload: unknown): boolean => {
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null || !isAppPage(frame.url)) return false;
    openMainWindow();
    if (typeof payload === "object" && payload !== null && (payload as { addMac?: unknown }).addMac === true) {
      appLinks.put({ kind: "add-mac" });
      if (window !== undefined && !window.isDestroyed()) window.webContents.send(APP_LINK_READY_CHANNEL);
    }
    return true;
  });
};

/** The browser pane (spec 2026-12-07): the views of this Mac's own window (never a host's window). */
let browserPanes: BrowserPanes | undefined;
const browserRoutes = makeRouteAsker((m) => server?.post(m));

/** The server's messages: the browser's commands go to the window's views, the rest to the notifier. */
const onShellMessage = (m: SERVER_TO_SHELL): void => {
  // MCP servers (Settings): the managed servers' secrets, kept in the Keychain (never logged).
  if (m.type === "mcp-secrets") {
    // Follow-ups batch 4: whether the Keychain saved them goes back, so a failed save shows.
    server?.post({ type: "mcp-secrets-kept", kept: writeMcpSecrets(m.values) });
    return;
  }
  // Account sign-in (spec 2026-12-11): the Worker refresh token, kept in the Keychain (never logged).
  if (m.type === "account-token") {
    writeAccountToken(m.refreshToken);
    return;
  }
  if (m.type === "background-state") {
    background.onState(m.state);
    return;
  }
  if (m.type === "update-swap") {
    background.setUpdating(m.on);
    return;
  }
  if (m.type === "print-page") {
    const from = server;
    void printPage(from?.endpoint.port ?? 0, m.url, m.paper).then((pdf) => from?.post({ type: "print-result", id: m.id, pdf }));
    return;
  }
  if (m.type === "draw-page") {
    const from = server;
    void drawPage(from?.endpoint.port ?? 0, m.url, m).then((drawn) => from?.post({ type: "draw-result", id: m.id, drawn }));
    return;
  }
  if (m.type === "browser-route") {
    browserRoutes.answered(m);
    return;
  }
  if (m.type !== "browser-command") {
    notifier.handle(m);
    return;
  }
  const panes = browserPanes;
  if (panes === undefined) {
    server?.post({ type: "browser-result", id: m.id, ok: false, text: BROWSER_COPY.noWindow });
    return;
  }
  void panes.run(m).then((result) => server?.post(result));
};

/** Everything this Mac's own window gets once it is open (the first one and every reopen). */
const installedWindows = new WeakSet<BrowserWindow>();
const installWindow = (opened: BrowserWindow): void => {
  installedWindows.add(opened);
  window = opened;
  installAuthUrlIpc(opened);
  installRemoteWindowIpc(opened);
  installLocalNetworkSettingsIpc(opened);
  installMailAppIpc(opened);
  installAppLinkIpc(opened);
  // A link that came before this window (a cold launch, or a reopen): the page asked before the
  // handler above existed, so it is told again now.
  opened.webContents.send(APP_LINK_READY_CHANNEL);
  installDictationIpc(opened);
  installSpeechOutIpc(opened);
  browserPanes = installBrowserIpc(opened, {
    sessionFor: (chatKey, projectId) => sessionFor(browserRoutes.ask, chatKey, projectId),
    used: (threadId) => server?.post({ type: "browser-used", threadId }),
  });
  installChromeImportIpc(opened, profile.dataDir);
  opened.on("closed", () => {
    if (window !== opened) return;
    browserPanes = undefined;
    sendWindowState();
  });
  watchWindowState(opened, sendWindowState);
  sendWindowState();
};

/** The window is being opened again: a second click waits for it. */
let opening = false;
/** Something asked for the window before the server was up (an app opened at login has none yet). */
let windowWanted = false;

/**
 * This Mac's window, in front: the one that is open, or a new one (the menu bar, the Dock, a
 * notification, a link, a second launch). A hidden E2E window is opened but never shown or focused.
 */
const openMainWindow = (): void => {
  if (window !== undefined && !window.isDestroyed()) {
    if (e2eHidden()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    app.focus({ steal: true });
    return;
  }
  if (server === undefined) {
    windowWanted = true;
    return;
  }
  if (opening) return;
  opening = true;
  const opened = openWindow(server.endpoint).then(async (win) => {
    // Closed again while it loaded.
    if (win.isDestroyed()) return;
    installWindow(win);
    if (stoppedWith !== undefined) await showEngineStopped(win, stoppedWith);
  });
  // The Dock icon comes back with the window.
  background.syncDock();
  opened
    .catch((error: unknown) => console.error(`[desktop] the window did not open: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      opening = false;
    });
};

/** The server is gone for good: replace the shell with the "engine stopped" page. */
const onServerStopped = (lastError: string): void => {
  background.onServerStopped();
  // Kept for a window opened later.
  stoppedWith = lastError;
  if (window && !window.isDestroyed()) void showEngineStopped(window, lastError);
};

/** Windows: the window its setup shows in (an app opened at login may have none yet). */
const setupWindow = (): BrowserWindow => {
  if (window === undefined || window.isDestroyed()) {
    window = createShellWindow().win;
    background.syncDock();
  }
  return window;
};
if (IS_WINDOWS) {
  installFolderPicker({ start: pickerStart, picked: pickedInLinux });
  // Windows shows a notification only for an app it knows by this name, which the installer's shortcut carries.
  if (process.platform === "win32") app.setAppUserModelId(APP_BUNDLE_ID);
}

/** Starts the server (and its respawns). The first start also installs what follows the server. */
const startServer = async (): Promise<SupervisedServer> => {
  // The server learns the window state after every (re)ready, never before: its first
  // parentPort message must stay the config. A respawn starts blind, so it is told again.
  const linux = IS_WINDOWS ? await windowsLinux(setupWindow) : undefined;
  const started = await superviseServer(APP_VERSION, { ...profile, linux, authUrl: resolveAuthUrl(), secrets: launchSecrets }, onServerStopped, {
    onShellMessage,
    onReady: () => queueMicrotask(sendWindowState),
  });
  server = started;
  stoppedWith = undefined;
  console.error(`[desktop] server ready on port ${started.endpoint.port} (version ${APP_VERSION})`);
  if (followsServer) return started;
  followsServer = true;
  // C1 §5: sleep and wake reach the board (posted to whichever server child is current).
  installPowerEvents(powerMonitor, (m) => server?.post(m));
  // HTML renders: a render frame never reaches this Mac or the private network.
  // The dev renderer's origin is the app page's own (a packaged app loads file://).
  const devRenderer = app.isPackaged ? undefined : process.env.AFTERMATH_RENDERER_URL;
  let appOrigins: string[] = [];
  try {
    if (devRenderer) {
      const dev = new URL(devRenderer);
      appOrigins = [dev.origin, `ws://${dev.host}`];
    }
  } catch {
    appOrigins = [];
  }
  installRenderGuard(session.defaultSession, () => server?.endpoint.port, appOrigins);
  return started;
};
let followsServer = false;

/** The engine page's Restart: a new server, then the app in the window again. */
let restarting = false;
const restartEngine = async (): Promise<void> => {
  if (restarting) return;
  restarting = true;
  try {
    const win = window;
    if (win !== undefined && !win.isDestroyed()) await showEngineRestarting(win);
    const started = await startServer();
    background.onServerRestarted();
    if (win === undefined || win.isDestroyed()) return;
    await reloadWindow(win, started.endpoint);
    if (!installedWindows.has(win)) installWindow(win);
    else sendWindowState();
  } catch (error) {
    if (error instanceof SetupLeft) return app.quit();
    const message = error instanceof Error ? error.message : String(error);
    if (server !== undefined) onServerStopped(message);
    else if (window !== undefined && !window.isDestroyed()) await showEngineNotStarted(window, message);
  } finally {
    restarting = false;
  }
};

/** The engine page's Show log: the server's log file, or its folder before there is one. */
const showServerLog = async (): Promise<void> => {
  const dir = linuxLogDir() ?? path.join(appFolders(process.platform, process.env, app.getPath("home"), path.join).logs, "Aftermath");
  if ((await shell.openPath(path.join(dir, "server.log"))) !== "") await shell.openPath(dir);
};
installEngineActions((action) => void (action === "restart" ? restartEngine() : showServerLog()));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // `aftermath://` links: what each one does is `app-link.ts`'s; here, how the window comes up.
  const linkHandlers: AppLinkHandlers = {
    focus: openMainWindow,
    deliver: (event) => {
      appLinks.put(event);
      // The open page takes it now; a window still opening takes it when its page starts.
      if (window !== undefined && !window.isDestroyed()) window.webContents.send(APP_LINK_READY_CHANNEL);
    },
  };

  app.on("second-instance", (_event, argv) => {
    console.error("[desktop] second-instance: focusing window");
    // Windows and Linux: a link opened while the app runs starts a second instance with it in argv.
    const link = linkInArgv(argv);
    if (link !== null) {
      handleAppLink(link, linkHandlers);
      return;
    }
    openMainWindow();
  });

  // The app answers `aftermath://`. A packaged Mac app declares it in its Info.plist; this makes it the
  // default handler (and registers it on Windows and Linux). Never from a dev or test run: that
  // would take the scheme from the installed app.
  if (app.isPackaged && !e2eHidden()) app.setAsDefaultProtocolClient(APP_SCHEME);
  // Windows and Linux: a cold launch's link is in this instance's own argv.
  if (process.platform !== "darwin") {
    const first = linkInArgv(process.argv);
    if (first !== null) handleAppLink(first, linkHandlers);
  }

  // Quit waits (bounded) for the server's graceful close to finish: Electron would otherwise tear
  // the utility process down while it is still ending PTYs, flushing records and closing the DB.
  let serverStopped = false;
  // ⌘Q closes the windows only, and the app stays in the menu bar (AFT-657): `background.ts` decides.
  app.on("before-quit", (event) => {
    if (background.keepOnQuit()) {
      event.preventDefault();
      return;
    }
    notifier.dispose();
    if (server === undefined || serverStopped) return;
    serverStopped = true;
    event.preventDefault();
    void server.stop(SERVER_STOP_GRACE_MS).finally(() => app.quit());
  });

  // macOS: closing the window keeps the app (and its server, agents and terminals) in the menu bar,
  // or in the Dock when it has no menu bar item. Linux and Windows have no Dock: without the tray item
  // closing quits, as it does for hidden E2E apps.
  app.on("window-all-closed", () => {
    if (background.staysWithoutWindow()) background.syncDock();
    else app.quit();
  });
  // macOS `aftermath://` links (the Info.plist's CFBundleURLTypes): `aftermath://signed-in` after a
  // sign-in brings the window to the front; `aftermath://join/<token>` also hands the page the token,
  // which asks before joining (`app-link.ts`). Installed before ready: a cold launch's link waits
  // in the inbox until the page takes it.
  installAppLinks(app, linkHandlers);
  app.on("activate", () => {
    if (background.allowed) openMainWindow();
  });

  void app.whenReady().then(async () => {
    if (e2eHidden()) app.dock?.hide();
    // A packaged app carries its icon in the bundle; dev mode sets the Dock icon by hand.
    else if (!app.isPackaged) app.dock?.setIcon(DEV_DOCK_ICON);
    installAppMenu();
    background.watchExits();
    // Create the BrowserWindow before awaiting the server so OS window + renderer creation overlap
    // with server startup. The page itself loads only after the server and render guard are ready.
    // Opened at login, the app starts in the menu bar with no window (AFT-657).
    const bootWindow = background.openedAtLogin() ? undefined : createShellWindow();
    window = bootWindow?.win;
    try {
      const started = await startServer();
      if (bootWindow === undefined && window !== undefined && !window.isDestroyed()) {
        // The setup needed a window: it becomes the app's.
        await reloadWindow(window, started.endpoint);
        installWindow(window);
        return;
      }
      if (bootWindow === undefined) {
        const hidden = await background.staysHidden();
        if (!hidden || windowWanted) openMainWindow();
        return;
      }
      const opened = await bootWindow.load(started.endpoint);
      if (!opened.isDestroyed()) {
        installWindow(opened);
        if (stoppedWith !== undefined) await showEngineStopped(opened, stoppedWith);
      }
    } catch (error) {
      if (error instanceof SetupLeft) {
        console.error(`[desktop] setup left: ${error.message}`);
        app.quit();
        return;
      }
      // Closing the pre-created boot window mid-load rejects `loadURL`/`loadFile` with ERR_ABORTED
      // even though the server is already healthy (Dock click reopens it cleanly).
      if (server !== undefined && bootWindow?.win.isDestroyed() !== false) return;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop] server failed to start: ${message}`);
      background.startFailed();
      window = bootWindow === undefined || bootWindow.win.isDestroyed()
        ? await openWindow({ error: message })
        : await bootWindow.load({ error: message });
      background.syncDock();
    }
  });
}
