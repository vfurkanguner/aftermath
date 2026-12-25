/* A spreadsheet's keys, for the listener and the Keyboard shortcuts dialog. Pure. */

export type SheetAction = "edit" | "clear" | "undo" | "redo" | "bold" | "italic" | "all" | "fill-down" | "leave" | "help";
interface SheetKey {
  readonly action: SheetAction;
  readonly keys: readonly [string, ...string[]];
  readonly mod?: boolean;
  readonly shift?: boolean;
  readonly label: string;
  readonly shown: readonly string[];
}
const SHEET_KEYS: readonly SheetKey[] = [
  { action: "edit", keys: ["f2"], label: "Edit the cell", shown: ["F2"] },
  { action: "clear", keys: ["backspace", "delete"], label: "Clear the cells", shown: ["⌫"] },
  { action: "bold", keys: ["b"], mod: true, label: "Bold", shown: ["⌘", "B"] },
  { action: "italic", keys: ["i"], mod: true, label: "Italic", shown: ["⌘", "I"] },
  { action: "fill-down", keys: ["d"], mod: true, label: "Fill down", shown: ["⌘", "D"] },
  { action: "all", keys: ["a"], mod: true, label: "Select everything", shown: ["⌘", "A"] },
  { action: "undo", keys: ["z"], mod: true, shift: false, label: "Undo", shown: ["⌘", "Z"] },
  { action: "redo", keys: ["z"], mod: true, shift: true, label: "Redo", shown: ["⇧", "⌘", "Z"] },
  { action: "leave", keys: ["escape"], label: "Leave", shown: ["Esc"] },
  { action: "help", keys: ["/"], mod: true, label: "Keyboard shortcuts", shown: ["⌘", "/"] },
];
type Keys = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;
export const sheetAction = (e: Keys): SheetAction | null => {
  if (e.altKey) return null;
  const key = e.key.toLowerCase();
  return SHEET_KEYS.find((k) => k.keys.includes(key) && (k.mod ?? false) === (e.metaKey || e.ctrlKey) && (k.shift === undefined || k.shift === e.shiftKey))?.action ?? null;
};
/** A key that writes: the cell takes it as its first letter. */
export const writes = (e: Keys): boolean => e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;
export const sheetKeyOf = (action: SheetAction): string => SHEET_KEYS.find((k) => k.action === action)!.shown.join("");

export const sheetShortcutLines = (): { readonly label: string; readonly keys: readonly string[] }[] => [
  { label: "Next cell down, then to the right", keys: ["↵", "⇥"] },
  { label: "Move, ⇧ to select, ⌘ to the edge", keys: ["←", "→"] },
  ...SHEET_KEYS.filter((k) => k.action !== "help" && k.action !== "leave").map((k) => ({ label: k.label, keys: k.shown })),
];
