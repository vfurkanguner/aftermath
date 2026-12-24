import { type ElectronApplication, expect, type Locator, type Page } from "@playwright/test";
import { createReporter } from "./report";

/*
 * Phase 11 helpers (side panels): the reporter, the layout constants the tests compare against
 * (mirrored from `apps/web/src/side/side-layout-store.ts`: E2E cannot import the app), and probes
 * for widths, transitions and focus. Everything else (scratch home, project, thread, relaunch)
 * comes from phase 10's helpers.
 */

export const PHASE = "phase-11";
export const p11 = createReporter(PHASE);

export {
  closeApp,
  connected,
  disposeTracker,
  newTracker,
  openThreadPanel,
  relaunchP10,
  setupP10,
  threadOf,
  UI_MS,
  type P10Env,
  type Tracker,
} from "./phase10";

/** `apps/web/src/side/side-layout-store.ts`. */
export const RIGHT_WIDTH_DEFAULT_PX = 420;
export const RIGHT_WIDTH_MIN_PX = 320;
export const RIGHT_WIDTH_MAX_SHARE = 0.5;
export const DOCK_MIN_PX = 400;
/** `--sidebar-width` in `styles.css`. */
export const SIDEBAR_WIDTH_PX = 260;
/** The window's minimum width (`apps/desktop/src/window.ts`). */
export const WINDOW_MIN_WIDTH_PX = 960;
/** A window wide enough that 50% of it is above every width a test drags to. */
export const WIDE_WINDOW = { width: 1400, height: 900 } as const;
/** A pixel of tolerance for sub-pixel layout. */
export const PX_TOLERANCE = 1;
/** The drag distances of `side-panel-resize`. */
export const DRAG_LEFT_PX = 200;
export const DRAG_FAR_PX = 2_000;

export const TOGGLE_COMBOS = { sidebar: "Meta+Alt+KeyS", sidePanel: "Meta+Alt+KeyJ" } as const;

/** The copy of the toggles' tooltips (plan Global Constraints). */
export const TOOLTIPS = {
  hideSidebar: "Hide sidebar ⌘⌥S",
  showSidebar: "Show sidebar ⌘⌥S",
  hideSidePanel: "Hide side panel ⌘⌥J",
  showSidePanel: "Show side panel ⌘⌥J",
} as const;

export async function widthOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  return box === null ? 0 : box.width;
}

export async function xOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element has no box");
  return box.x;
}

/** Waits until no CSS transition is running: the width animations of the sidebar and the column. */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const MAX_ROUNDS = 10;
    for (let i = 0; i < MAX_ROUNDS; i++) {
      const running = document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition && a.playState === "running");
      if (running.length === 0) return;
      await Promise.allSettled(running.map((a) => a.finished));
    }
  });
}

export const setWindowSize = (
  app: ElectronApplication,
  width: number,
  height: number,
): Promise<void> =>
  app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setSize(size.width, size.height),
    { width, height },
  );

/** The window's inner width, as the column's 50% cap reads it. */
export const innerWidth = (page: Page): Promise<number> => page.evaluate(() => window.innerWidth);

/** Where focus is: the test id of the closest element that has one, plus whether it is inside `side-panel`. */
export function focusFacts(
  page: Page,
): Promise<{ testId: string | null; insideSidePanel: boolean; insideSidebar: boolean }> {
  return page.evaluate(() => {
    const el = document.activeElement;
    return {
      testId: el?.closest("[data-testid]")?.getAttribute("data-testid") ?? null,
      insideSidePanel: el?.closest('[data-testid="side-panel"]') != null,
      insideSidebar: el?.closest('[data-testid="sidebar"]') != null,
    };
  });
}

export const KEYS = {
  leftOpen: "aftermath.side.leftOpen",
  rightOpen: "aftermath.side.rightOpen",
  rightWidth: "aftermath.side.rightWidth",
} as const;
/** Tab presses of a walk through the page (enough to pass every stop of the shell). */
export const TAB_WALK_STEPS = 30;

export const setStored = (page: Page, key: string, value: string): Promise<void> =>
  page.evaluate(([k, v]) => window.localStorage.setItem(k as string, v as string), [key, value]);
export const getStored = (page: Page, key: string): Promise<string | null> =>
  page.evaluate((k) => window.localStorage.getItem(k), key);

/** Presses Tab `steps` times and returns where focus was after each press. */
export async function tabWalk(
  page: Page,
  steps: number,
): Promise<{ insideSidePanel: boolean; insideSidebar: boolean }[]> {
  const out: { insideSidePanel: boolean; insideSidebar: boolean }[] = [];
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("Tab");
    const f = await focusFacts(page);
    out.push({ insideSidePanel: f.insideSidePanel, insideSidebar: f.insideSidebar });
  }
  return out;
}

/** Tries to focus `testId` from script; true when it holds focus afterwards (an inert element refuses). */
export const canFocus = (page: Page, testId: string): Promise<boolean> =>
  page.evaluate((id) => {
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    el?.focus();
    return el !== null && document.activeElement === el;
  }, testId);

// ---------------------------------------------------------------- Task 2: the column's tabs

export const SIDE_EMPTY_COPY = "Open a thread to use the side panel";
export const WORKTREE_PENDING_NOTE = "Available after the first message";
export const NEW_TAB_PAGE_HEADING = "Open";

export type SideTabFacts = { id: string | null; kind: string | null; selected: boolean };

/** The column's tab strip, in order. */
export const sideTabsOf = (page: Page): Promise<SideTabFacts[]> =>
  page.getByTestId("side-tab").evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute("data-tab-id"),
      kind: el.getAttribute("data-kind"),
      selected: el.getAttribute("aria-selected") === "true",
    })),
  );

/** Opens the column through its toggle when it is closed. */
export async function openColumn(page: Page): Promise<void> {
  const panel = page.getByTestId("side-panel");
  if ((await panel.getAttribute("data-open")) === "true") return;
  await page.getByTestId("toggle-side-panel").click();
  await settled(page);
}

// ---------------------------------------------------------------- Task 3: terminal tabs

/** The column's mounted terminal view (one at most: only the active tab's body is mounted). */
export const sideTerminal = (page: Page): Locator => page.getByTestId("side-terminal");

/** How long a new PTY may take to go live (spawn, first attach): the shared UI ceiling. */
export const LIVE_TERMINAL_MS = 10_000;

/** Waits for the column's terminal view to be live with a terminal id, and returns that id. */
export async function liveSideTerminal(page: Page, ms = LIVE_TERMINAL_MS): Promise<string> {
  const view = sideTerminal(page);
  await expect(view).toHaveAttribute("data-state", "live", { timeout: ms });
  const id = await view.getAttribute("data-terminal-id");
  if (id === null || id === "") throw new Error("a live side terminal has no terminal id");
  return id;
}

/** xterm's rows joined with nothing between them: a line the column's width wrapped reads whole. */
export const joinedRows = (view: Locator): Promise<string> =>
  view.evaluate((root) => {
    const rows = root.querySelector(".xterm-rows");
    if (rows === null) return "";
    return [...rows.children].map((r) => (r.textContent ?? "").replace(/ /g, " ").replace(/\s+$/, "")).join("");
  });

/** The `window.name` value that arms the socket hook init script for one navigation. */
export const SOCKET_HOOK_FLAG = "aftermath-e2e-socket-hook-once";

/**
 * Wraps the page's `WebSocket` (from the next load on): every socket is kept on
 * `window.__e2eSockets`, and `window.__e2eOnSend(socket, data)` sees each string sent. The app's
 * RPC client builds its socket from the global constructor, so its frames pass through here. Armed
 * by a one-shot `window.name` flag, then the page reloads.
 */
export async function installSocketHook(page: Page): Promise<void> {
  await page.addInitScript((flag) => {
    if (window.name !== flag) return;
    window.name = "";
    const w = window as unknown as {
      __e2eSockets: WebSocket[];
      __e2eOnSend: ((socket: WebSocket, data: string) => void) | null;
      __e2eOnMessage: ((socket: WebSocket, data: string) => boolean) | null;
      WebSocket: typeof WebSocket;
    };
    w.__e2eSockets = [];
    w.__e2eOnSend = null;
    w.__e2eOnMessage = null;
    const Native = window.WebSocket;
    class Hooked extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        w.__e2eSockets.push(this);
        // The first listener: `__e2eOnMessage` returning true swallows a frame before the app sees it.
        this.addEventListener("message", (ev) => {
          const hook = w.__e2eOnMessage;
          if (hook !== null && typeof ev.data === "string" && hook(this, ev.data)) ev.stopImmediatePropagation();
        });
      }
      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        super.send(data);
        const hook = w.__e2eOnSend;
        if (hook !== null && typeof data === "string") hook(this, data);
      }
    }
    w.WebSocket = Hooked;
  }, SOCKET_HOOK_FLAG);
  await page.evaluate((flag) => {
    window.name = flag;
  }, SOCKET_HOOK_FLAG);
  await page.reload();
}

/** An app frame that asks the server to open a terminal. */
export const OPEN_TERMINAL_FRAME = '"tag":"OpenTerminal"';

/**
 * What the hooks saw of the answer to the armed `OpenTerminal`: the number of mounted
 * `side-terminal` views when its Exit frame arrived, and the PTY pid the answer named.
 */
export type AnswerFacts = { viewsAtAnswer: number | null; pid: number | null };

/**
 * The next `OpenTerminal` the app sends: right after it leaves, `act` runs in a microtask (before
 * any answer can arrive). The answer's Exit frame is observed, never swallowed: the mounted
 * `side-terminal` count and the pid it names are kept for `answerFacts`. One-shot.
 */
const armOnOpen = (page: Page, act: { rowTitle?: string; click?: string }): Promise<void> =>
  page.evaluate(
    ([frame, rowTitle, click]) => {
      type Hooks = {
        __e2eOnSend: ((s: WebSocket, d: string) => void) | null;
        __e2eOnMessage: ((s: WebSocket, d: string) => boolean) | null;
        __e2eAnswer: { viewsAtAnswer: number | null; pid: number | null };
      };
      const w = window as unknown as Hooks;
      w.__e2eAnswer = { viewsAtAnswer: null, pid: null };
      const items = (data: string): Record<string, unknown>[] => {
        try {
          const parsed: unknown = JSON.parse(data);
          return (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
        } catch {
          return [];
        }
      };
      w.__e2eOnSend = (_socket, data) => {
        if (!data.includes(frame as string)) return;
        const request = items(data).find((m) => m.tag === "OpenTerminal");
        if (request === undefined) return;
        w.__e2eOnSend = null;
        const id = String(request.id);
        w.__e2eOnMessage = (_s, incoming) => {
          if (!items(incoming).some((m) => m._tag === "Exit" && String(m.requestId) === id)) return false;
          w.__e2eOnMessage = null;
          const pid = /"pid":(\d+)/.exec(incoming);
          w.__e2eAnswer = {
            viewsAtAnswer: document.querySelectorAll('[data-testid="side-terminal"]').length,
            pid: pid === null ? null : Number(pid[1]),
          };
          return false;
        };
        queueMicrotask(() => {
          if (rowTitle !== "") {
            [...document.querySelectorAll<HTMLElement>('[data-testid="thread-row"]')]
              .find((r) => (r.textContent ?? "").includes(rowTitle as string))
              ?.click();
          }
          if (click !== "") document.querySelector<HTMLElement>(click as string)?.click();
        });
      };
    },
    [OPEN_TERMINAL_FRAME, act.rowTitle ?? "", act.click ?? ""] as const,
  );

/** A chat switch (the sidebar row titled `title`) while the next open is in flight. */
export const armSwitchOnOpen = (page: Page, title: string): Promise<void> => armOnOpen(page, { rowTitle: title });

/** A click on `selector` while the next open is in flight (a tab's close, a dock tab's close). */
export const armClickOnOpen = (page: Page, selector: string): Promise<void> => armOnOpen(page, { click: selector });

export const answerFacts = (page: Page): Promise<AnswerFacts> =>
  page.evaluate(() => (window as unknown as { __e2eAnswer?: AnswerFacts }).__e2eAnswer ?? { viewsAtAnswer: null, pid: null });

/** Counts every `OpenTerminal` the app sends from now on (replaces any armed send hook). */
export const countOpenSends = (page: Page): Promise<void> =>
  page.evaluate((frame) => {
    const w = window as unknown as { __e2eOnSend: ((s: WebSocket, d: string) => void) | null; __e2eOpenSends: number };
    w.__e2eOpenSends = 0;
    w.__e2eOnSend = (_s, data) => {
      if (data.includes(frame)) w.__e2eOpenSends += 1;
    };
  }, OPEN_TERMINAL_FRAME);

export const openSends = (page: Page): Promise<number> =>
  page.evaluate(() => (window as unknown as { __e2eOpenSends?: number }).__e2eOpenSends ?? -1);

/** The terminal client's open entries not yet landed (`__aftermathDiag().terminal.opening`; -1 when missing). */
export const terminalOpening = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => { terminal?: { opening?: number } } }).__aftermathDiag;
    return typeof probe === "function" ? (probe().terminal?.opening ?? -1) : -1;
  });

/** A close code in the application range: the client treats the socket as dropped. */
export const DROP_CLOSE_CODE = 4001;

/**
 * The next `OpenTerminal` the app sends reaches the server, which opens the PTY and answers; that
 * answer is swallowed before the app sees it and the socket is closed: an open whose answer was
 * lost to a socket drop. One-shot.
 */
export const armDropOnOpen = (page: Page): Promise<void> =>
  page.evaluate(
    ([frame, code]) => {
      type Hooks = {
        __e2eOnSend: ((s: WebSocket, d: string) => void) | null;
        __e2eOnMessage: ((s: WebSocket, d: string) => boolean) | null;
      };
      const w = window as unknown as Hooks;
      const items = (data: string): Record<string, unknown>[] => {
        try {
          const parsed: unknown = JSON.parse(data);
          return (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
        } catch {
          return [];
        }
      };
      w.__e2eOnSend = (_socket, data) => {
        if (!data.includes(frame as string)) return;
        const request = items(data).find((m) => m.tag === "OpenTerminal");
        if (request === undefined) return;
        w.__e2eOnSend = null;
        const id = String(request.id);
        w.__e2eOnMessage = (socket, incoming) => {
          if (!items(incoming).some((m) => m._tag === "Exit" && String(m.requestId) === id)) return false;
          w.__e2eOnMessage = null;
          socket.close(code as number);
          return true;
        };
      };
    },
    [OPEN_TERMINAL_FRAME, DROP_CLOSE_CODE] as const,
  );

// ---------------------------------------------------------------- Task 4: holds

/** `TERMINAL_DETACHED_TTL_MS` (contracts) and the reaper's period (`terminal-service.ts`). */
export const TERMINAL_DETACHED_TTL_MS = 60_000;
export const REAPER_EVERY_MS = 10_000;
/** Past the TTL plus one full reaper pass, with a margin: an unheld idle PTY is gone by then. */
export const UNSEEN_PAST_TTL_MS = TERMINAL_DETACHED_TTL_MS + REAPER_EVERY_MS + 5_000;

type TerminalDiag = { sideHolds?: number; receivedUnits?: Record<string, number> };
const terminalDiag = (page: Page): Promise<TerminalDiag | null> =>
  page.evaluate(() => {
    const probe = (window as unknown as { __aftermathDiag?: () => { terminal?: TerminalDiag } }).__aftermathDiag;
    return typeof probe === "function" ? (probe().terminal ?? null) : null;
  });

/** The column PTYs held now (`__aftermathDiag().terminal.sideHolds`; -1 when missing). */
export const sideHolds = async (page: Page): Promise<number> => (await terminalDiag(page))?.sideHolds ?? -1;

/** Terminal output units this page received for `terminalId` (-1 when the counter is missing). */
export const receivedUnits = async (page: Page, terminalId: string): Promise<number> => {
  const units = (await terminalDiag(page))?.receivedUnits;
  return units === undefined ? -1 : (units[terminalId] ?? 0);
};
