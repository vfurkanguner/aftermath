/* A PDF's keys, for the listener and the Keyboard shortcuts dialog. Pure. */

export type PdfAction = "find" | "find-next" | "find-back" | "zoom-in" | "zoom-out" | "fit" | "actual-size" | "next" | "back" | "first" | "last" | "help";
interface PdfKey {
  readonly action: PdfAction;
  readonly keys: readonly [string, ...string[]];
  readonly mod?: boolean;
  /** Left out: Shift may be held to type the key itself. */
  readonly shift?: boolean;
  readonly label: string;
  readonly shown: readonly string[];
}
export const PDF_KEYS: readonly PdfKey[] = [
  { action: "find", keys: ["f"], mod: true, shift: false, label: "Find in the PDF", shown: ["⌘", "F"] },
  { action: "find-next", keys: ["g"], mod: true, shift: false, label: "Next match", shown: ["⌘", "G"] },
  { action: "find-back", keys: ["g"], mod: true, shift: true, label: "Previous match", shown: ["⇧", "⌘", "G"] },
  { action: "next", keys: ["n", "arrowright"], label: "Next page", shown: ["→"] },
  { action: "back", keys: ["p", "arrowleft"], label: "Previous page", shown: ["←"] },
  { action: "first", keys: ["home"], label: "First page", shown: ["Home"] },
  { action: "last", keys: ["end"], label: "Last page", shown: ["End"] },
  { action: "zoom-in", keys: ["+", "="], label: "Zoom in", shown: ["+"] },
  { action: "zoom-out", keys: ["-"], label: "Zoom out", shown: ["−"] },
  { action: "fit", keys: ["0"], label: "Fit the width", shown: ["0"] },
  { action: "actual-size", keys: ["1"], label: "Zoom to 100%", shown: ["1"] },
  { action: "help", keys: ["?"], label: "Keyboard shortcuts", shown: ["?"] },
];
export const pdfAction = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): PdfAction | null => {
  if (e.altKey) return null;
  const key = e.key.toLowerCase();
  return PDF_KEYS.find((k) => k.keys.includes(key) && (k.mod ?? false) === (e.metaKey || e.ctrlKey) && (k.shift === undefined || k.shift === e.shiftKey))?.action ?? null;
};
export const pdfKeyOf = (action: PdfAction): string => PDF_KEYS.find((k) => k.action === action)!.shown.join("");
export const pdfShortcutLines = (): { readonly label: string; readonly keys: readonly string[] }[] => PDF_KEYS.filter((k) => k.action !== "help").map((k) => ({ label: k.label, keys: k.shown }));
