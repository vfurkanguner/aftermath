/*
 * The composer's prompt history: the last prompts sent from any composer, newest first, recalled
 * with ↑ and ↓ like a shell (and like the Claude and Codex apps). It lives in `localStorage` (a
 * per-profile store: the desktop points its profile at the data dir); every access is guarded, so
 * a blocked or full store only means no history.
 */

export const PROMPT_HISTORY_KEY = "aftermath.promptHistory.v1";
export const PROMPT_HISTORY_MAX = 100;

/** `list` with `text` as its newest entry: an earlier copy moves up, the oldest fall off past `max`. */
export const pushPrompt = (
  list: ReadonlyArray<string>,
  text: string,
  max = PROMPT_HISTORY_MAX,
): string[] => {
  if (text.trim() === "") return [...list];
  return [text, ...list.filter((t) => t !== text)].slice(0, max);
};

export const readPromptHistory = (): string[] => {
  try {
    const raw = window.localStorage.getItem(PROMPT_HISTORY_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "").slice(0, PROMPT_HISTORY_MAX);
  } catch {
    return [];
  }
};

export const recordPrompt = (text: string): void => {
  try {
    window.localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(pushPrompt(readPromptHistory(), text)));
  } catch {
    // A blocked or full store: the prompt is still sent, only not remembered.
  }
};

/** A walk through the history: where it stands, and the unsent text it set aside. */
export interface HistoryWalk {
  /** The snapshot walked (newest first), taken when the walk began. */
  readonly entries: ReadonlyArray<string>;
  /** The entry shown; -1 is the set-aside draft. */
  readonly index: number;
  readonly draft: string;
}

export type HistoryDirection = "older" | "newer";

/**
 * Whether ↑/↓ walks the history rather than moving the caret: the caret (no selection) sits on
 * the input's first line for ↑ or its last line for ↓, or the input still shows exactly what the
 * walk put there (so a recalled multi-line prompt can be stepped past in one press).
 */
export const walksHistory = (
  direction: HistoryDirection,
  value: string,
  selectionStart: number,
  selectionEnd: number,
  walk: HistoryWalk | null,
): boolean => {
  if (selectionStart !== selectionEnd) return false;
  // ↓ with no walk under way has nothing newer to show.
  if (direction === "newer" && walk === null) return false;
  if (walk !== null && value === shownText(walk)) return true;
  return direction === "older"
    ? !value.slice(0, selectionStart).includes("\n")
    : !value.slice(selectionStart).includes("\n");
};

export const shownText = (walk: HistoryWalk): string =>
  walk.index === -1 ? walk.draft : (walk.entries[walk.index] ?? walk.draft);

/**
 * One step of a walk: `walk` null starts one from `value` (set aside as the draft). Returns null
 * when there is nothing further that way (the oldest entry, or an empty history).
 */
export const stepHistory = (
  direction: HistoryDirection,
  value: string,
  walk: HistoryWalk | null,
  readEntries: () => ReadonlyArray<string> = readPromptHistory,
): HistoryWalk | null => {
  const current: HistoryWalk = walk ?? { entries: readEntries(), index: -1, draft: value };
  const index = direction === "older" ? current.index + 1 : current.index - 1;
  if (index < -1 || index >= current.entries.length) return null;
  return { ...current, index };
};
