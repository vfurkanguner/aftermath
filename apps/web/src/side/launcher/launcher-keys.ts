import { COMMAND_GLYPH } from "@/dock/shortcuts";

/*
 * ⌘1…⌘8 on the "Open" page: the Nth tool card. No dock or app shortcut uses ⌘ + a digit
 * (`dock/shortcuts.ts`, the desktop menu), so they clash with none; they act only while the page
 * shows. Matched by physical key (`Digit1`…): on AZERTY a digit needs ⇧, and ⌘& must still be ⌘1,
 * as browsers' own tab keys do.
 */

export const TOOL_SHORTCUTS_MAX = 8;

const DIGIT_CODE = /^Digit([1-9])$/;

/** The tool index (0-based) `e` asks for, or null. */
export const toolShortcutIndex = (e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "code">): number | null => {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing) return null;
  const m = DIGIT_CODE.exec(e.code);
  if (m === null) return null;
  const n = Number(m[1]);
  return n <= TOOL_SHORTCUTS_MAX ? n - 1 : null;
};

/** The chip a card shows for its index (`⌘1`), or null past the last. */
export const toolShortcutLabel = (index: number): string | null =>
  index < TOOL_SHORTCUTS_MAX ? `${COMMAND_GLYPH}${index + 1}` : null;
