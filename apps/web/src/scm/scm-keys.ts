/*
 * UI 2 (2026-12-08): the Source Control keys, kept by the UI v3 Git page's header (its Fetch, Pull
 * and Push buttons name them in their tooltips). They work while focus is inside the page
 * (`scmKeyAction`).
 */

/** The page's own keys: ⌥⌘F fetch, ⌥⌘↓ pull, ⌥⌘↑ push (no text field edits with these). */
export const SCM_KEYS = { fetch: ["⌥", "⌘", "F"], pull: ["⌥", "⌘", "↓"], push: ["⌥", "⌘", "↑"] } as const;

export const scmKeyAction = (e: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "code">): "fetch" | "pull" | "push" | null => {
  if (!e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey) return null;
  if (e.code === "KeyF") return "fetch";
  if (e.code === "ArrowDown") return "pull";
  if (e.code === "ArrowUp") return "push";
  return null;
};
