import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_DEFAULTS, type BackgroundState, NOTHING_RUNNING } from "@aftermath/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The wiring around `decideQuit`: that each thing which must really quit the app does set its reason.
const fake = vi.hoisted(() => ({
  userData: "",
  quit: vi.fn(),
  ask: vi.fn(),
  closeWindow: vi.fn(),
  windows: 1,
  packaged: false,
  dock: { show: vi.fn(async () => undefined), hide: vi.fn(), isVisible: () => false },
  power: new Map<string, () => void>(),
  signals: new Map<string, () => void>(),
  act: undefined as ((action: { type: "quit" }) => void | Promise<void>) | undefined,
}));
vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return fake.packaged;
    },
    getLoginItemSettings: () => ({ wasOpenedAtLogin: true }),
    quit: fake.quit,
    focus: () => undefined,
    getPath: () => fake.userData,
    dock: fake.dock,
  },
  BrowserWindow: { getAllWindows: () => Array.from({ length: fake.windows }, () => ({ close: fake.closeWindow })) },
  dialog: { showMessageBox: fake.ask },
  powerMonitor: { on: (event: string, run: () => void) => fake.power.set(event, run) },
}));
vi.mock("./tray.js", () => ({
  safeAction: (run: () => void) => run,
  createTray: (act: typeof fake.act) => {
    fake.act = act;
    return { show: (model: unknown) => model !== null };
  },
}));
vi.mock("./window.js", () => ({ e2eHidden: () => false }));

const { installBackground } = await import("./background.js");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const idle: BackgroundState = { running: NOTHING_RUNNING, needsYou: 0, items: [], prefs: BACKGROUND_DEFAULTS };
const busy: BackgroundState = { ...idle, running: { ...NOTHING_RUNNING, cards: 1 } };
const notify = vi.fn();

const started = (state: BackgroundState | null = idle) => {
  const background = installBackground({ post: () => undefined, openMain: () => undefined, notify });
  background.watchExits();
  if (state !== null) background.onState(state);
  return background;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fake.windows = 1;
  fake.packaged = false;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  fake.userData = mkdtempSync(path.join(tmpdir(), "aft-657-"));
  vi.spyOn(process, "on").mockImplementation(((event: string, run: () => void) => {
    fake.signals.set(event, run);
    return process;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
  rmSync(fake.userData, { recursive: true, force: true });
});

describe("⌘Q", () => {
  it("closes the windows and stays, with or without something running, and says so once", () => {
    const background = started(idle);
    expect(background.keepOnQuit()).toBe(true);
    background.onState(busy);
    expect(background.keepOnQuit()).toBe(true);
    expect(fake.closeWindow).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it("quits before the server's first state, and after the server stopped for good", () => {
    expect(started(null).keepOnQuit()).toBe(false);
    const background = started(busy);
    background.onServerStopped();
    expect(background.keepOnQuit()).toBe(false);
  });
});

describe("opened at login", () => {
  it("keeps the Dock icon once the failed start's window is closed: there is no menu bar item", () => {
    fake.packaged = true;
    fake.windows = 0;
    const background = started(null);
    expect(background.openedAtLogin()).toBe(true);
    expect(fake.dock.hide).toHaveBeenCalledTimes(1);
    background.startFailed();
    fake.windows = 1;
    background.syncDock();
    fake.windows = 0;
    background.syncDock();
    expect(fake.dock.show).toHaveBeenCalledTimes(1);
    expect(fake.dock.hide).toHaveBeenCalledTimes(1);
  });
});

describe("a real quit", () => {
  it("comes from the menu bar's Quit, at once with nothing running", () => {
    const background = started(idle);
    void fake.act!({ type: "quit" });
    expect(fake.ask).not.toHaveBeenCalled();
    expect(fake.quit).toHaveBeenCalledTimes(1);
    expect(background.keepOnQuit()).toBe(false);
  });
  it("comes from the menu bar's Quit only once confirmed while something runs", async () => {
    const background = started(busy);
    fake.ask.mockResolvedValueOnce({ response: 1 });
    await fake.act!({ type: "quit" });
    expect(fake.quit).not.toHaveBeenCalled();
    expect(background.keepOnQuit()).toBe(true);
    fake.ask.mockResolvedValueOnce({ response: 0 });
    await fake.act!({ type: "quit" });
    expect(fake.quit).toHaveBeenCalledTimes(1);
    expect(background.keepOnQuit()).toBe(false);
  });
  it("comes from the update's swap, until the swap gives up", () => {
    const failed = started();
    failed.setUpdating(true);
    failed.setUpdating(false);
    expect(failed.keepOnQuit()).toBe(true);
    failed.setUpdating(true);
    expect(failed.keepOnQuit()).toBe(false);
  });
  it("comes from a logout or shutdown, and not long after a cancelled one", () => {
    const cancelled = started();
    fake.power.get("shutdown")!();
    vi.advanceTimersByTime(2 * 60_000);
    expect(cancelled.keepOnQuit()).toBe(true);
    fake.power.get("shutdown")!();
    expect(cancelled.keepOnQuit()).toBe(false);
  });
  it.each(["SIGTERM", "SIGINT", "SIGHUP"])("comes from %s", (signal) => {
    const background = started();
    fake.signals.get(signal)!();
    expect(fake.quit).toHaveBeenCalledTimes(1);
    expect(background.keepOnQuit()).toBe(false);
  });
});
