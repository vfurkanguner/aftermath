import type { BackgroundPrefs, BackgroundState, NeedsYouItem, RunningCounts, ShellEvent } from "@aftermath/contracts";

/*
 * AFT-657: what the menu bar item shows and what a quit does. Pure: `tray.ts` draws it and
 * `background.ts` acts on it.
 */

export const APP_NAME = "Aftermath";
export const KEEPS_RUNNING_NOTICE = "Aftermath keeps running in the menu bar. Quit it from there to stop your agents.";
/** A longer "Needs you" title is cut in the menu. */
export const MENU_TITLE_MAX = 60;

export type TrayIcon = "template" | "attention";

export type TrayAction =
  | { readonly type: "open"; readonly target?: ShellEvent }
  | { readonly type: "check-release" }
  | { readonly type: "quit" };

export type TrayMenuItem =
  | { readonly kind: "separator" }
  /** `action` null: a line that only says something. */
  | { readonly kind: "item"; readonly id: string; readonly label: string; readonly action: TrayAction | null };

export interface TrayModel {
  readonly icon: TrayIcon;
  readonly tooltip: string;
  readonly menu: ReadonlyArray<TrayMenuItem>;
}

const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const joined = (parts: ReadonlyArray<string>): string =>
  parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const notZero = (parts: ReadonlyArray<readonly [number, string]>): string[] => parts.filter(([n]) => n > 0).map(([, text]) => text);

/** Everything that runs: what quitting would stop. */
export const runningTotal = (r: RunningCounts): number => r.cards + r.chats + r.tasks + r.terminals + r.merges + r.jobs;

const others = (r: RunningCounts): Array<readonly [number, string]> => [
  [r.terminals, counted(r.terminals, "terminal")],
  [r.merges, counted(r.merges, "merge")],
  [r.jobs, counted(r.jobs, "background job")],
];

/** "3 cards running · 1 needs you", "1 card and 2 terminals running", "Nothing running". */
export const statusText = (s: Pick<BackgroundState, "running" | "needsYou">): string => {
  const r = s.running;
  const parts = notZero([
    [r.cards, counted(r.cards, "card")],
    [r.chats, counted(r.chats, "chat")],
    [r.tasks, counted(r.tasks, "scheduled task")],
    ...others(r),
  ]);
  const running = parts.length === 0 ? "Nothing running" : `${joined(parts)} running`;
  return s.needsYou === 0 ? running : `${running} · ${needsYouText(s.needsYou)}`;
};

const needsYouText = (n: number): string => (n === 1 ? "1 needs you" : `${n} need you`);

/** "Aftermath: 2 running · 1 needs you"; just the name when there is nothing to say. */
export const tooltipText = (s: Pick<BackgroundState, "running" | "needsYou">): string => {
  const total = runningTotal(s.running);
  const parts = notZero([
    [total, `${total} running`],
    [s.needsYou, needsYouText(s.needsYou)],
  ]);
  return parts.length === 0 ? APP_NAME : `${APP_NAME}: ${parts.join(" · ")}`;
};

/** "3 agents are running. Quit and stop them?" */
export const confirmQuitText = (r: RunningCounts): string => {
  const agents = r.cards + r.chats + r.tasks;
  const parts = notZero([[agents, counted(agents, "agent")], ...others(r)]);
  const one = runningTotal(r) === 1;
  return `${joined(parts)} ${one ? "is" : "are"} running. Quit and stop ${one ? "it" : "them"}?`;
};

const itemTarget = (i: NeedsYouItem): ShellEvent | undefined => {
  if (i.threadId !== null) return { type: "focus-thread", projectId: i.projectId, threadId: i.threadId, cardId: i.cardId };
  return i.cardId === null ? undefined : { type: "open-card", projectId: i.projectId, cardId: i.cardId };
};

const menuTitle = (title: string): string => {
  const chars = [...title.replace(/\s+/g, " ").trim()];
  if (chars.length === 0) return "Untitled";
  return chars.length <= MENU_TITLE_MAX ? chars.join("") : `${chars.slice(0, MENU_TITLE_MAX - 1).join("").trimEnd()}…`;
};

const SEPARATOR: TrayMenuItem = { kind: "separator" };
const item = (id: string, label: string, action: TrayAction | null): TrayMenuItem => ({ kind: "item", id, label, action });

export const buildTrayModel = (s: BackgroundState): TrayModel => ({
  icon: s.needsYou > 0 ? "attention" : "template",
  tooltip: tooltipText(s),
  menu: [
    item("open", `Open ${APP_NAME}`, { type: "open" }),
    item("status", statusText(s), null),
    ...(s.items.length === 0 ? [] : [SEPARATOR, item("needs-title", "Needs you", null)]),
    ...s.items.map((i, n) => {
      const target = itemTarget(i);
      return item(`needs-${n}`, menuTitle(i.title), { type: "open", ...(target === undefined ? {} : { target }) });
    }),
    ...(s.items.length === 0 ? [] : [SEPARATOR]),
    item("new-chat", "New thread", { type: "open", target: { type: "new-chat" } }),
    SEPARATOR,
    item("settings", "Settings…", { type: "open", target: { type: "open-settings" } }),
    item("updates", "Check for Updates…", { type: "check-release" }),
    SEPARATOR,
    item("quit", `Quit ${APP_NAME}`, { type: "quit" }),
  ],
});

export interface QuitFacts {
  /** The app may live on with no window: macOS, and never a hidden E2E app (unless its test asks for it). */
  readonly allowed: boolean;
  /** The menu bar item is really there: without it nothing could bring the app back. */
  readonly trayShown: boolean;
  /** Something asked for a real quit: the menu bar's Quit, the update's swap, a logout or shutdown, a signal. */
  readonly forced: boolean;
  /** The server stopped for good: there is nothing left to keep running. */
  readonly serverStopped: boolean;
  /** Null: the server has not said yet, so there is no menu bar item to go to either. */
  readonly prefs: BackgroundPrefs | null;
}

/**
 * What ⌘Q (any quit AppKit or the app menu asks for) does. With the switch on it always goes to the
 * menu bar, whether or not anything runs (owner, 2026-12-23): scheduled tasks and the phone need the app.
 */
export const decideQuit = (f: QuitFacts): "quit" | "background" =>
  f.allowed && f.trayShown && !f.forced && !f.serverStopped && f.prefs !== null && f.prefs.showInMenuBar && f.prefs.keepRunning ? "background" : "quit";
