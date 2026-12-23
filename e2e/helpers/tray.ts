import type { ElectronApplication } from "@playwright/test";

/*
 * AFT-657: the menu bar item. A hidden E2E main never makes a real one: it records what the item
 * would show on `globalThis.__aftermathTray`, and `click(id)` runs that menu item's own action.
 * With `AFTERMATH_TEST_BACKGROUND=on` the hidden app also lives on in the background as a real one
 * does (without it, closing the window or quitting ends a hidden app, as every other spec expects).
 */

export const TRAY_ENV = { AFTERMATH_TEST_BACKGROUND: "on" } as const;

export type TrayItem = { id: string; label: string; enabled: boolean };
export type TrayState = {
  /** `none`: no menu bar item. */
  icon: "none" | "template" | "attention";
  tooltip: string;
  menu: TrayItem[];
  /** Whether the app would be in the Dock. */
  dock: boolean;
  /** The last "Open at login" the app asked macOS for; null: never. */
  openAtLogin: boolean | null;
};
type Hook = { state: () => TrayState; click: (id: string) => void };

export const trayState = (app: ElectronApplication): Promise<TrayState> =>
  app.evaluate(() => {
    const hook = (globalThis as unknown as { __aftermathTray?: Hook }).__aftermathTray;
    if (hook === undefined) throw new Error("globalThis.__aftermathTray is missing");
    return hook.state();
  });

export const clickTray = (app: ElectronApplication, id: string): Promise<void> =>
  app.evaluate((_electron, itemId) => {
    const hook = (globalThis as unknown as { __aftermathTray?: Hook }).__aftermathTray;
    if (hook === undefined) throw new Error("globalThis.__aftermathTray is missing");
    hook.click(itemId);
  }, id);

/** The label of the menu's item `id` ("" when it has none). */
export const trayLabel = async (app: ElectronApplication, id: string): Promise<string> =>
  (await trayState(app)).menu.find((i) => i.id === id)?.label ?? "";

export const windowCount = (app: ElectronApplication): Promise<number> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

/** What ⌘Q does: AppKit asks the app to terminate, which Electron runs as `app.quit()`. */
export const pressQuit = (app: ElectronApplication): Promise<void> => app.evaluate(({ app: a }) => a.quit());

/** Answers the next confirm dialogs with button `response`; what each one asked is kept. */
export const answerDialogs = (app: ElectronApplication, response: number): Promise<void> =>
  app.evaluate(({ dialog }, n) => {
    const store = globalThis as unknown as { __trayDialogs?: string[] };
    store.__trayDialogs ??= [];
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string };
      store.__trayDialogs!.push(options.message);
      return { response: n, checkboxChecked: false };
    }) as never;
  }, response);

export const dialogsAsked = (app: ElectronApplication): Promise<string[]> =>
  app.evaluate(() => (globalThis as unknown as { __trayDialogs?: string[] }).__trayDialogs ?? []);

/** Whether the app has quit. Playwright's `process()` throws once it has let go of an app that did. */
export const hasExited = (app: ElectronApplication): boolean => {
  try {
    const child = app.process();
    return child.exitCode !== null || child.signalCode !== null;
  } catch {
    return true;
  }
};

/** Resolves once the app's process has exited (ask before it quits). */
export const exited = (app: ElectronApplication): Promise<void> => {
  const child = app.process();
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
};
