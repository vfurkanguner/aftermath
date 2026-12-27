/*
 * The canvas's keys, as other design tools have them: single letters while the design has the
 * focus, never in a text box. One table for the listener and the Keyboard shortcuts dialog. Pure.
 */

export type DesignAction =
  | "move"
  | "select"
  | "comment"
  | "note"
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
  | "hand"
  | "copy"
  | "cut"
  | "invert"
  | "matching"
  | "inside"
  | "outside"
  | "next-sibling"
  | "previous-sibling"
  | "forward"
  | "backward"
  | "to-front"
  | "to-back"
  | "align-left"
  | "align-center"
  | "align-right"
  | "align-top"
  | "align-middle"
  | "align-bottom"
  | "align-spread-x"
  | "align-spread-y"
  | "flip-x"
  | "flip-y"
  | "bold"
  | "italic"
  | "underline"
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
  /** Another key for the same: not in the dialog. */
  readonly also?: boolean;
}

export const DESIGN_KEYS: readonly DesignKey[] = [
  { action: "play", keys: ["enter"], mod: true, label: "Play", shown: ["⌘", "↵"] },
  { action: "move", keys: ["v"], shift: false, label: "Move" },
  { action: "select", keys: ["s"], shift: false, label: "Select an element" },
  { action: "hand", keys: ["h"], shift: false, label: "Hand" },
  { action: "comment", keys: ["c"], shift: false, label: "Comment" },
  { action: "note", keys: ["m"], shift: false, label: "Note" },
  { action: "layers", keys: ["l"], shift: false, label: "Layers" },
  { action: "tweaks", keys: ["t"], shift: false, label: "Tweaks" },
  { action: "properties", keys: ["p"], shift: false, label: "Properties" },
  { action: "fit", keys: ["0"], shift: false, label: "Fit the page" },
  { action: "fit", keys: ["1"], shift: true, label: "Fit the page", also: true },
  { action: "actual-size", keys: ["1"], shift: false, label: "Zoom to 100%" },
  { action: "actual-size", keys: ["0"], shift: true, label: "Zoom to 100%", also: true },
  { action: "actual-size", keys: ["0"], mod: true, label: "Zoom to 100%", also: true },
  { action: "zoom-to-screen", keys: ["2"], label: "Zoom to what is taken" },
  { action: "zoom-in", keys: ["+", "="], label: "Zoom in" },
  { action: "zoom-in", keys: ["+", "="], mod: true, label: "Zoom in", also: true },
  { action: "zoom-out", keys: ["-"], label: "Zoom out" },
  { action: "zoom-out", keys: ["-"], mod: true, label: "Zoom out", also: true },
  { action: "next-screen", keys: ["n"], shift: false, label: "Next screen" },
  { action: "previous-screen", keys: ["n"], shift: true, label: "Previous screen", shown: ["⇧", "N"] },
  { action: "next-page", keys: ["pagedown", "]"], label: "Next page", shown: ["]"] },
  { action: "previous-page", keys: ["pageup", "["], label: "Previous page", shown: ["["] },
  { action: "inside", keys: ["enter"], shift: false, canvasOnly: true, label: "Go into it, or edit its text", shown: ["↵"] },
  { action: "outside", keys: ["enter"], shift: true, canvasOnly: true, label: "Go to what holds it", shown: ["⇧", "↵"] },
  { action: "next-sibling", keys: ["tab"], shift: false, canvasOnly: true, label: "Next beside it", shown: ["⇥"] },
  { action: "previous-sibling", keys: ["tab"], shift: true, canvasOnly: true, label: "Previous beside it", shown: ["⇧", "⇥"] },
  { action: "select-all", keys: ["a"], mod: true, shift: false, label: "Take everything beside it, or every screen", shown: ["⌘", "A"] },
  { action: "invert", keys: ["a"], mod: true, shift: true, label: "Take the others instead", shown: ["⇧", "⌘", "A"] },
  { action: "matching", keys: ["a"], mod: true, alt: true, label: "Take the same element on every screen", shown: ["⌥", "⌘", "A"] },
  { action: "rename", keys: ["f2"], canvasOnly: true, label: "Rename the screen", shown: ["F2"] },
  { action: "copy", keys: ["c"], mod: true, shift: false, canvasOnly: true, label: "Copy", shown: ["⌘", "C"] },
  { action: "cut", keys: ["x"], mod: true, shift: false, canvasOnly: true, label: "Cut", shown: ["⌘", "X"] },
  { action: "duplicate", keys: ["d"], mod: true, shift: false, label: "Duplicate", shown: ["⌘", "D"] },
  { action: "duplicate", keys: ["d"], shift: false, label: "Duplicate", also: true },
  { action: "remove", keys: ["backspace", "delete"], canvasOnly: true, label: "Remove what is taken", shown: ["⌫"] },
  { action: "hide", keys: ["h"], mod: true, shift: true, label: "Hide the screen", shown: ["⇧", "⌘", "H"] },
  { action: "lock", keys: ["l"], mod: true, shift: true, label: "Lock or unlock", shown: ["⇧", "⌘", "L"] },
  { action: "lock", keys: ["l"], shift: true, label: "Lock or unlock", also: true },
  { action: "group", keys: ["g"], mod: true, shift: false, label: "Group", shown: ["⌘", "G"] },
  { action: "ungroup", keys: ["g"], mod: true, shift: true, label: "Ungroup", shown: ["⇧", "⌘", "G"] },
  { action: "ungroup", keys: ["backspace"], mod: true, canvasOnly: true, label: "Ungroup", also: true },
  { action: "forward", keys: ["]"], mod: true, shift: false, label: "One place on", shown: ["⌘", "]"] },
  { action: "backward", keys: ["["], mod: true, shift: false, label: "One place back", shown: ["⌘", "["] },
  { action: "to-front", keys: ["bracketright"], mod: true, alt: true, label: "To the end", shown: ["⌥", "⌘", "]"] },
  { action: "to-back", keys: ["bracketleft"], mod: true, alt: true, label: "To the start", shown: ["⌥", "⌘", "["] },
  { action: "align-left", keys: ["a"], alt: true, shift: false, label: "Align left", shown: ["⌥", "A"] },
  { action: "align-center", keys: ["h"], alt: true, shift: false, label: "Align centres, across", shown: ["⌥", "H"] },
  { action: "align-right", keys: ["d"], alt: true, shift: false, label: "Align right", shown: ["⌥", "D"] },
  { action: "align-top", keys: ["w"], alt: true, shift: false, label: "Align top", shown: ["⌥", "W"] },
  { action: "align-middle", keys: ["v"], alt: true, shift: false, label: "Align centres, down", shown: ["⌥", "V"] },
  { action: "align-bottom", keys: ["s"], alt: true, shift: false, label: "Align bottom", shown: ["⌥", "S"] },
  { action: "align-spread-x", keys: ["h"], alt: true, shift: true, label: "Spread across", shown: ["⌥", "⇧", "H"] },
  { action: "align-spread-y", keys: ["v"], alt: true, shift: true, label: "Spread down", shown: ["⌥", "⇧", "V"] },
  { action: "flip-x", keys: ["h"], shift: true, label: "Flip across", shown: ["⇧", "H"] },
  { action: "flip-y", keys: ["v"], shift: true, label: "Flip upside down", shown: ["⇧", "V"] },
  { action: "bold", keys: ["b"], mod: true, shift: false, label: "Bold", shown: ["⌘", "B"] },
  { action: "italic", keys: ["i"], mod: true, shift: false, label: "Italic", shown: ["⌘", "I"] },
  { action: "underline", keys: ["u"], mod: true, shift: false, label: "Underline", shown: ["⌘", "U"] },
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
  // Shift writes a sign over a digit, another one on every keyboard: ⇧0 to ⇧2 go by their place.
  const digit = e.shiftKey ? /^Digit([0-2])$/.exec(e.code ?? "")?.[1] : undefined;
  const key = e.altKey ? (e.code ?? "").replace(/^Key/, "").toLowerCase() : (digit ?? e.key.toLowerCase());
  const mod = e.metaKey || e.ctrlKey;
  return DESIGN_KEYS.find((k) => k.keys.includes(key) && (k.mod ?? false) === mod && (k.alt ?? false) === e.altKey && (k.shift === undefined || k.shift === e.shiftKey) && (onCanvas || k.canvasOnly !== true))?.action ?? null;
};

/** What an empty request box leaves to the canvas: a letter begins the request, every other key is about what is taken. */
export const passesBox = (e: Pressed): boolean => e.metaKey || e.altKey || /^(?:Arrow\w+|Backspace|Delete|Enter|Tab)$/.test(e.key);

/** For the dialog: every key once, those that go together on one line. */
export const designShortcutLines = (): { readonly label: string; readonly keys: readonly string[] }[] => [
  ...DESIGN_KEYS.filter((k) => k.action !== "help" && k.action !== "leave" && k.also !== true).map((k) => ({ label: k.label, keys: k.shown ?? [k.keys[0].toUpperCase()] })),
  { label: "Paste", keys: ["⌘", "V"] },
  { label: "Move what is taken, ⇧ by 10", keys: ["←", "→"] },
  { label: "Resize it, ⇧ by 10", keys: ["⌃", "⌘", "→"] },
  { label: "Pan while held", keys: ["Space"] },
  { label: "Show distances while held", keys: ["⌥"] },
  { label: "Take several, or keep to one line", keys: ["⇧"] },
  { label: "Take what is inside, or skip the snapping", keys: ["⌘"] },
];
