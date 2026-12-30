import type { SearchKind } from "@aftermath/contracts";
import type { ShortcutId } from "@/dock/shortcuts";
import { modWith } from "@/lib/os";

/*
 * Spotlight (phase 10) constants. The names and values are fixed by the phase-10 plan's Global
 * Constraints; the labels are UI copy (English, sentence case).
 */

/** Quiet time after the last keystroke before a `Search` request leaves. */
export const SPOTLIGHT_DEBOUNCE_MS = 60;
/**
 * While a reply reports `indexPending > 0`, the same query is sent again this long after it, so
 * the "Indexing… n left" count falls and the hits fill in (only while the Spotlight is open).
 */
export const SPOTLIGHT_INDEXING_REFRESH_MS = 1_000;
/** Threads listed under "Recent threads" on an empty query. */
export const SPOTLIGHT_RECENT_THREADS = 8;
/** A leading prefix restricts the list to one group and is stripped before the request. */
export const SPOTLIGHT_PREFIXES = { commands: ">", cards: "#", files: "/" } as const;
export type SpotlightPrefixScope = keyof typeof SPOTLIGHT_PREFIXES;
/** The shortcut that opens the Spotlight (`⌘K`). */
export const SPOTLIGHT_SHORTCUT_ID: ShortcutId = "spotlight";

/** Group headings, in display order after Commands. */
export const SEARCH_GROUP_LABELS: Readonly<Record<SearchKind, string>> = {
  thread: "Threads",
  turn: "Messages",
  card: "Cards",
  file: "Files",
};
export const COMMANDS_GROUP_LABEL = "Commands";
export const RECENT_GROUP_LABEL = "Recent threads";

export const SPOTLIGHT_TITLE = "Search";
export const SPOTLIGHT_DESCRIPTION = "Search threads, messages, cards and files, or run a command.";
export const SPOTLIGHT_PLACEHOLDER = "Search or type > for commands, # for cards, / for files";
export const SCOPE_PROJECT_LABEL = "This project";
export const FILES_TRUNCATED_TEXT = "File list truncated";
export const SEARCH_FAILED_TEXT = "Search failed";
export const indexingText = (left: number): string => `Indexing… ${left} left`;
/** Under "No results": what to try next (manual finding m02). The prefixes come from `SPOTLIGHT_PREFIXES`. */
export const EMPTY_HINT_TEXT = `Try fewer words, or start with ${SPOTLIGHT_PREFIXES.commands} for commands, ${SPOTLIGHT_PREFIXES.cards} for cards, ${SPOTLIGHT_PREFIXES.files} for files`;
/** The footer's key legend (manual finding m03): the keys `SpotlightBody` handles. */
export const KEY_HINTS_TEXT = `↑↓ move · Enter open · ${modWith("Enter")} open to the right`;
export const emptyText = (query: string): string => `No results for “${query}”`;
