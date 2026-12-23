import { Schema } from "effect";

/*
 * AFT-657: Aftermath in the menu bar, and in the background with no window. The server counts what
 * runs and what waits for the owner and tells the desktop main (`background-state`), which draws the
 * menu bar item and decides what a quit does. Browser-safe: Schema only.
 */

export const BACKGROUND_SETTINGS_KEY = "background";

/** Settings › General › Background (macOS). */
export const BackgroundPrefs = Schema.Struct({
  /** The menu bar item. Off: a closed window leaves the app in the Dock, and quitting quits. */
  showInMenuBar: Schema.Boolean,
  /** ⌘Q always keeps the app in the menu bar, whether or not anything runs; only the menu bar's Quit quits. */
  keepRunning: Schema.Boolean,
  /** macOS opens the app at login, in the menu bar only. */
  openAtLogin: Schema.Boolean,
});
export type BackgroundPrefs = typeof BackgroundPrefs.Type;
export const BACKGROUND_DEFAULTS: BackgroundPrefs = { showInMenuBar: true, keepRunning: true, openAtLogin: false };

/** What runs now, by kind: what quitting the app would stop. */
export const RunningCounts = Schema.Struct({
  /** Card runs (agents and test suites). */
  cards: Schema.Int,
  /** Turns of chats outside those cards. */
  chats: Schema.Int,
  /** Scheduled tasks' runs. */
  tasks: Schema.Int,
  /** Open terminals. */
  terminals: Schema.Int,
  /** Merges the queue is working on. */
  merges: Schema.Int,
  /** What agents left running in the background: jobs, shells and subagents. */
  jobs: Schema.Int,
});
export type RunningCounts = typeof RunningCounts.Type;
export const NOTHING_RUNNING: RunningCounts = { cards: 0, chats: 0, tasks: 0, terminals: 0, merges: 0, jobs: 0 };

/** The menu lists this many "Needs you" items. */
export const TRAY_NEEDS_YOU_MAX = 5;

/** A card that needs the owner, or a chat waiting for an approval or an answer. */
export const NeedsYouItem = Schema.Struct({
  title: Schema.String,
  projectId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
});
export type NeedsYouItem = typeof NeedsYouItem.Type;

export const BackgroundState = Schema.Struct({
  running: RunningCounts,
  /** How many need the owner; `items` holds the first `TRAY_NEEDS_YOU_MAX`. */
  needsYou: Schema.Int,
  items: Schema.Array(NeedsYouItem).check(Schema.isMaxLength(TRAY_NEEDS_YOU_MAX)),
  prefs: BackgroundPrefs,
});
export type BackgroundState = typeof BackgroundState.Type;
