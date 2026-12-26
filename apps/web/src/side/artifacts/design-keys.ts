/*
 * The canvas's keys, as other design tools have them: single letters while the design has the
 * focus, never in a text box. One table for the listener and the Keyboard shortcuts dialog. Pure.
 */

export type DesignAction =
  | "move"
  | "select"
  | "comment"
  | "layers"
  | "tweaks"
  | "play"
  | "fit"
  | "actual-size"
  | "zoom-to-screen"
  | "zoom-in"
  | "zoom-out"
  | "next-screen"
  | "previous-screen"
  | "next-page"
  | "previous-page"
  | "rename"
  | "duplicate"
  | "hide"
  | "remove"
  | "arrange"
  | "undo"
  | "redo"
  | "properties"
  | "lock"
  | "group"
  | "ungroup"
  | "select-all"
  | "copy-styles"
  | "paste-styles"
  | "find"
  | "rulers"
  | "grid"
  | "leave"
  | "help";

interface DesignKey {
  readonly action: DesignAction;
  /** `KeyboardEvent.key`s, in lower case; the first is shown. */
  readonly keys: readonly [string, ...string[]];
  readonly mod?: boolean;
  /** Option writes another letter on a Mac: matched by the key's place. */
  readonly alt?: boolean;
  /** Left out: Shift may be held to type the key itself (`?`, `+`). */
  readonly shift?: boolean;
  /** Only while the canvas itself has the focus: on a button the key is the button's. */
  readonly canvasOnly?: boolean;
  readonly label: string;
  readonly shown?: readonly string[];
}

export const DESIGN_KEYS: readonly DesignKey[] = [
  { action: "play", keys: ["enter"], mod: true, label: "Play", shown: ["⌘", "↵"] },
  { action: "move", keys: ["v"], shift: false, label: "Move" },
  { action: "select", keys: ["s"], shift: false, label: "Select an element" },
  { action: "comment", keys: ["c"], shift: false, label: "Comment" },
  { action: "layers", keys: ["l"], shift: false, label: "Layers" },
  { action: "tweaks", keys: ["t"], shift: false, label: "Tweaks" },
  { action: "properties", keys: ["p"], shift: false, label: "Properties" },
  { action: "fit", keys: ["0"], label: "Fit the page" },
  { action: "actual-size", keys: ["1"], label: "Zoom to 100%" },
  { action: "zoom-to-screen", keys: ["2"], label: "Zoom to the screen" },
  { action: "zoom-in", keys: ["+", "="], label: "Zoom in" },
  { action: "zoom-out", keys: ["-"], label: "Zoom out" },
  { action: "next-screen", keys: ["n"], shift: false, label: "Next screen" },
  { action: "previous-screen", keys: ["n"], shift: true, label: "Previous screen", shown: ["⇧", "N"] },
  { action: "next-page", keys: ["pagedown", "]"], label: "Next page", shown: ["]"] },
  { action: "previous-page", keys: ["pageup", "["], label: "Previous page", shown: ["["] },
  { action: "rename", keys: ["enter", "f2"], mod: false, canvasOnly: true, label: "Rename the screen", shown: ["↵"] },
  { action: "duplicate", keys: ["d"], shift: false, label: "Duplicate what is taken" },
  { action: "hide", keys: ["h"], shift: false, label: "Hide the screen" },
  { action: "remove", keys: ["backspace", "delete"], canvasOnly: true, label: "Remove what is taken", shown: ["⌫"] },
  { action: "lock", keys: ["l"], shift: true, label: "Lock or unlock", shown: ["⇧", "L"] },
  { action: "select-all", keys: ["a"], mod: true, shift: false, label: "Take every screen", shown: ["⌘", "A"] },
  { action: "group", keys: ["g"], mod: true, shift: false, label: "Group", shown: ["⌘", "G"] },
  { action: "ungroup", keys: ["backspace"], mod: true, label: "Ungroup", shown: ["⌘", "⌫"] },
  { action: "copy-styles", keys: ["c"], mod: true, alt: true, label: "Copy an element's styles", shown: ["⌥", "⌘", "C"] },
  { action: "paste-styles", keys: ["v"], mod: true, alt: true, label: "Paste styles", shown: ["⌥", "⌘", "V"] },
  { action: "find", keys: ["f"], mod: true, shift: false, label: "Find and replace", shown: ["⌘", "F"] },
  { action: "rulers", keys: ["r"], shift: true, label: "Rulers and guides", shown: ["⇧", "R"] },
  { action: "grid", keys: ["g"], shift: true, label: "Column grid", shown: ["⇧", "G"] },
  { action: "arrange", keys: ["a"], shift: false, label: "Tidy up the page" },
  { action: "undo", keys: ["z"], mod: true, shift: false, label: "Undo", shown: ["⌘", "Z"] },
  { action: "redo", keys: ["z"], mod: true, shift: true, label: "Redo", shown: ["⇧", "⌘", "Z"] },
  { action: "leave", keys: ["escape"], label: "Leave", shown: ["Esc"] },
  { action: "help", keys: ["?"], label: "Keyboard shortcuts" },
];

type Pressed = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { readonly code?: string };

export const designAction = (e: Pressed, onCanvas: boolean): DesignAction | null => {
  const key = e.altKey ? (e.code ?? "").replace(/^Key/, "").toLowerCase() : e.key.toLowerCase();
  const mod = e.metaKey || e.ctrlKey;
  return DESIGN_KEYS.find((k) => k.keys.includes(key) && (k.mod ?? false) === mod && (k.alt ?? false) === e.altKey && (k.shift === undefined || k.shift === e.shiftKey) && (onCanvas || k.canvasOnly !== true))?.action ?? null;
};

/** For the dialog: every key once, those that go together on one line. */
export const designShortcutLines = (): { readonly label: string; readonly keys: readonly string[] }[] => [
  ...DESIGN_KEYS.filter((k) => k.action !== "help" && k.action !== "leave").map((k) => ({ label: k.label, keys: k.shown ?? [k.keys[0].toUpperCase()] })),
  { label: "Move the screens, ⇧ by 10", keys: ["←", "→"] },
];
