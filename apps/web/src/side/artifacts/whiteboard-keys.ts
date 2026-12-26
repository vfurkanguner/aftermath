/* A whiteboard's keys, for the listener and the Keyboard shortcuts dialog. Pure. */

export const BOARD_TOOLS = ["select", "hand", "note", "box", "ellipse", "diamond", "text", "arrow", "line", "pen", "frame"] as const;
export type BoardTool = (typeof BOARD_TOOLS)[number];
export type BoardAction = BoardTool | "undo" | "redo" | "remove" | "duplicate" | "all" | "front" | "back" | "write" | "fit" | "actual-size" | "zoom-in" | "zoom-out" | "leave" | "help";

interface BoardKey {
  readonly action: BoardAction;
  readonly keys: readonly [string, ...string[]];
  readonly mod?: boolean;
  /** Left out: Shift may be held to type the key itself. */
  readonly shift?: boolean;
  readonly label: string;
  readonly shown?: readonly string[];
}
export const BOARD_KEYS: readonly BoardKey[] = [
  { action: "select", keys: ["v"], shift: false, label: "Select" },
  { action: "hand", keys: ["h"], shift: false, label: "Move the view" },
  { action: "note", keys: ["n"], shift: false, label: "Note" },
  { action: "box", keys: ["r"], shift: false, label: "Box" },
  { action: "ellipse", keys: ["o"], shift: false, label: "Ellipse" },
  { action: "diamond", keys: ["d"], shift: false, label: "Diamond" },
  { action: "text", keys: ["t"], shift: false, label: "Text" },
  { action: "arrow", keys: ["a"], shift: false, label: "Arrow" },
  { action: "line", keys: ["l"], shift: false, label: "Line" },
  { action: "pen", keys: ["p"], shift: false, label: "Pen" },
  { action: "frame", keys: ["f"], shift: false, label: "Frame" },
  { action: "write", keys: ["enter", "f2"], label: "Write in the item", shown: ["↵"] },
  { action: "duplicate", keys: ["d"], shift: true, label: "Duplicate", shown: ["⇧", "D"] },
  { action: "remove", keys: ["backspace", "delete"], label: "Remove", shown: ["⌫"] },
  { action: "front", keys: ["]"], label: "Bring to front" },
  { action: "back", keys: ["["], label: "Send to back" },
  { action: "all", keys: ["a"], mod: true, shift: false, label: "Select everything", shown: ["⌘", "A"] },
  { action: "undo", keys: ["z"], mod: true, shift: false, label: "Undo", shown: ["⌘", "Z"] },
  { action: "redo", keys: ["z"], mod: true, shift: true, label: "Redo", shown: ["⇧", "⌘", "Z"] },
  { action: "fit", keys: ["0"], label: "Fit the whiteboard" },
  { action: "actual-size", keys: ["1"], label: "Zoom to 100%" },
  { action: "zoom-in", keys: ["+", "="], label: "Zoom in" },
  { action: "zoom-out", keys: ["-"], label: "Zoom out" },
  { action: "leave", keys: ["escape"], label: "Leave", shown: ["Esc"] },
  { action: "help", keys: ["?"], label: "Keyboard shortcuts" },
];

export const boardAction = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): BoardAction | null => {
  if (e.altKey) return null;
  const key = e.key.toLowerCase();
  return BOARD_KEYS.find((k) => k.keys.includes(key) && (k.mod ?? false) === (e.metaKey || e.ctrlKey) && (k.shift === undefined || k.shift === e.shiftKey))?.action ?? null;
};
export const boardKeyOf = (action: BoardAction): string => {
  const k = BOARD_KEYS.find((one) => one.action === action)!;
  return (k.shown ?? [k.keys[0].toUpperCase()]).join("");
};
export const whiteboardShortcutLines = (): { readonly label: string; readonly keys: readonly string[] }[] => [
  ...BOARD_KEYS.filter((k) => k.action !== "help" && k.action !== "leave").map((k) => ({ label: k.label, keys: k.shown ?? [k.keys[0].toUpperCase()] })),
  { label: "Move the items, ⇧ by 10", keys: ["←", "→"] },
];
