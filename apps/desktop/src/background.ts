import { existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type BackgroundState, NOTHING_RUNNING, type SHELL_TO_SERVER } from "@aftermath/contracts";
import { app, BrowserWindow, dialog, powerMonitor } from "electron";
import { APP_NAME, buildTrayModel, confirmQuitText, decideQuit, KEEPS_RUNNING_NOTICE, runningTotal, type TrayAction, type TrayIcon, type TrayModel } from "./tray-model.js";
import { createTray, safeAction, type TrayItem } from "./tray.js";
import { LOGIN_FLAG, setLinuxAutostart } from "./autostart.js";
import { IS_MAC } from "./os.js";
import { e2eHidden } from "./window.js";

/*
 * AFT-657: the app with no window. Closing the last window leaves the menu bar item only (no Dock
 * icon), and ⌘Q always does the same instead of quitting, whether or not anything runs: only the
 * menu bar's Quit ends the app. Without the item (switched off, or macOS gave none) both are as they
 * were: the app stays in the Dock, and quitting quits.
 *
 * Linux and Windows have a tray for the menu bar and no Dock: there, without the item, closing the
 * last window quits, and closing it with the item says once where the app went.
 *
 * A hidden E2E app never touches the menu bar, the Dock or the login items: what they would show is
 * recorded on `globalThis.__aftermathTray`, and the app lives on without a window only when its
 * test asks for it (`AFTERMATH_TEST_BACKGROUND=on`).
 */

const TEST_ENV = "AFTERMATH_TEST_BACKGROUND";
const NOTICE_FILE = "background-notice-shown";
const NOTICE_ID = "background-notice";

/** A quit this soon after macOS announced a logout or shutdown is part of it (the owner may cancel one). */
const SHUTDOWN_MS = 2 * 60_000;
/** macOS ignores hiding the Dock icon right after it was shown: checked again after this. */
const DOCK_SETTLE_MS = 1_500;
/** Opened at login: how long the server may take to say whether there is a menu bar item to start in. */
const FIRST_STATE_MS = 5_000;
const CONFIRM_QUIT = 0;
const CONFIRM_CANCEL = 1;

/** Main-process test hook, present only when `e2eHidden()`. */
export interface TraySink {
  state(): {
    icon: TrayIcon | "none";
    tooltip: string;
    menu: Array<{ id: string; label: string; enabled: boolean }>;
    dock: boolean;
    openAtLogin: boolean | null;
  };
  click(id: string): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __aftermathTray: TraySink | undefined;
}

export interface BackgroundDeps {
  readonly post: (m: SHELL_TO_SERVER) => void;
  /** Opens this Mac's window, or brings it to the front. */
  readonly openMain: () => void;
  readonly notify: (m: { readonly notificationId: string; readonly title: string; readonly body: string; readonly silent: boolean }) => void;
}

export interface Background {
  /** Not a hidden E2E app: closing every window need not end the app. */
  readonly allowed: boolean;
  onState(state: BackgroundState): void;
  /** The update's swap script is about to quit the app, or gave up. */
  setUpdating(on: boolean): void;
  /** The server stopped for good: nothing runs any more. */
  onServerStopped(): void;
  /** The owner restarted it. */
  onServerRestarted(): void;
  /** `before-quit`: true when the app stays, in the background (the quit must then be prevented). */
  keepOnQuit(): boolean;
  /** The last window closed: whether the app lives on (on a Mac always, elsewhere only in the tray). */
  staysWithoutWindow(): boolean;
  /** The Dock icon as it should be now; call when a window opened or the last one closed. */
  syncDock(): void;
  /** After ready: signals, and logout or shutdown, really quit. */
  watchExits(): void;
  /** After ready: whether macOS opened the app at login. The Dock icon then waits for a window. */
  openedAtLogin(): boolean;
  /** Opened at login: whether to stay in the menu bar with no window. */
  staysHidden(): Promise<boolean>;
  /** The server did not start: with no menu bar item to start in, the Dock icon is the way back. */
  startFailed(): void;
}

export const installBackground = (deps: BackgroundDeps): Background => {
  const hidden = e2eHidden();
  const allowed = !hidden || process.env[TEST_ENV] === "on";
  let state: BackgroundState | null = null;
  let trayShown = false;
  let updating = false;
  let quitting = false;
  let serverStopped = false;
  let shutdownAt = Number.NEGATIVE_INFINITY;
  let confirming = false;
  /** Opened at login and not decided yet: no Dock icon, though there is no menu bar item either. */
  let loginStart = false;
  let dock = true;
  let openAtLogin: boolean | null = null;
  let firstState: () => void = () => undefined;
  const hasState = new Promise<void>((resolve) => {
    firstState = resolve;
  });

  const setDock = (show: boolean): void => {
    if (dock === show) return;
    dock = show;
    if (hidden) return;
    if (show) {
      // The app is a menu bar one until now: it comes to the front only once it has its Dock icon.
      void app.dock?.show().then(() => {
        if (dock && BrowserWindow.getAllWindows().length > 0) app.focus({ steal: true });
      });
      return;
    }
    app.dock?.hide();
    setTimeout(() => {
      if (!dock && app.dock?.isVisible() === true) app.dock.hide();
    }, DOCK_SETTLE_MS);
  };
  const syncDock = (): void => {
    if (allowed) setDock(BrowserWindow.getAllWindows().length > 0 || !(trayShown || loginStart));
  };

  const quit = (): void => {
    quitting = true;
    app.quit();
  };
  const confirmAndQuit = async (): Promise<void> => {
    if (confirming) return;
    if (state === null || runningTotal(state.running) === 0) return quit();
    confirming = true;
    try {
      // With no window the question would open behind the app the owner is in.
      if (!hidden) app.focus({ steal: true });
      const { response } = await dialog.showMessageBox({
        type: "warning",
        message: confirmQuitText(state.running),
        buttons: [`Quit ${APP_NAME}`, "Cancel"],
        defaultId: CONFIRM_QUIT,
        cancelId: CONFIRM_CANCEL,
      });
      if (response === CONFIRM_QUIT) quit();
    } finally {
      confirming = false;
    }
  };
  const act = (action: TrayAction): void | Promise<void> => {
    if (action.type === "quit") return confirmAndQuit();
    if (action.type === "check-release") return deps.post({ type: "check-release" });
    // The page acts on it once it listens: the server keeps it for a window that still opens.
    if (action.target !== undefined) deps.post({ type: "open", target: action.target });
    deps.openMain();
  };

  let recorded: TrayModel | null = null;
  const recorder: TrayItem = {
    show: (model) => {
      recorded = model;
      return model !== null;
    },
  };
  const tray = hidden ? recorder : createTray(act);
  if (hidden) {
    globalThis.__aftermathTray = {
      state: () => ({
        icon: recorded?.icon ?? "none",
        tooltip: recorded?.tooltip ?? "",
        menu: (recorded?.menu ?? []).flatMap((m) => (m.kind === "item" ? [{ id: m.id, label: m.label, enabled: m.action !== null }] : [])),
        dock,
        openAtLogin,
      }),
      click: (id) => {
        const found = recorded?.menu.find((m) => m.kind === "item" && m.id === id);
        if (found?.kind !== "item" || found.action === null) return;
        const { action } = found;
        safeAction(() => act(action))();
      },
    };
  }

  const setLoginItem = (on: boolean): void => {
    openAtLogin = on;
    if (hidden || !app.isPackaged) return;
    if (process.platform === "linux") setLinuxAutostart(on, os.homedir(), process.env, process.execPath);
    else app.setLoginItemSettings({ openAtLogin: on, ...(IS_MAC ? {} : { args: [LOGIN_FLAG] }) });
  };

  const noticeOnce = (): void => {
    const file = path.join(app.getPath("userData"), NOTICE_FILE);
    if (existsSync(file)) return;
    try {
      writeFileSync(file, "");
    } catch {
      // Not kept: it is said once more next time.
    }
    deps.notify({ notificationId: NOTICE_ID, title: APP_NAME, body: KEEPS_RUNNING_NOTICE, silent: true });
  };

  const onState = (next: BackgroundState): void => {
    // Only a change of the switch reaches macOS, so an owner who removed the login item in System
    // Settings does not get it back at the next launch.
    if (state !== null && state.prefs.openAtLogin !== next.prefs.openAtLogin) setLoginItem(next.prefs.openAtLogin);
    state = next;
    trayShown = tray.show(next.prefs.showInMenuBar ? buildTrayModel(next) : null);
    firstState();
    syncDock();
  };

  return {
    allowed,
    onState,
    setUpdating: (on) => {
      updating = on;
    },
    onServerStopped: () => {
      serverStopped = true;
      if (state !== null) onState({ ...state, running: NOTHING_RUNNING, needsYou: 0, items: [] });
    },
    onServerRestarted: () => {
      serverStopped = false;
    },
    keepOnQuit: () => {
      const forced = quitting || updating || Date.now() - shutdownAt < SHUTDOWN_MS;
      if (decideQuit({ allowed, trayShown, forced, serverStopped, prefs: state?.prefs ?? null }) === "quit") {
        // Decided: the quit that follows the server's stop is not asked again.
        quitting = true;
        return false;
      }
      for (const win of BrowserWindow.getAllWindows()) win.close();
      noticeOnce();
      return true;
    },
    staysWithoutWindow: () => {
      if (!allowed || IS_MAC) return allowed;
      if (!trayShown || quitting) return false;
      noticeOnce();
      return true;
    },
    syncDock,
    watchExits: () => {
      if (!allowed) return;
      powerMonitor.on("shutdown", () => {
        shutdownAt = Date.now();
      });
      for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, quit);
    },
    openedAtLogin: () => {
      loginStart = allowed && !hidden && app.isPackaged && (IS_MAC ? app.getLoginItemSettings().wasOpenedAtLogin : process.argv.includes(LOGIN_FLAG));
      if (loginStart) syncDock();
      return loginStart;
    },
    startFailed: () => {
      loginStart = false;
    },
    staysHidden: async () => {
      await Promise.race([hasState, new Promise<void>((resolve) => setTimeout(resolve, FIRST_STATE_MS))]);
      loginStart = false;
      // The owner's own login item (the switch off) opens the window, as it always did.
      return trayShown && state?.prefs.openAtLogin === true;
    },
  };
};
