import { shortcutKeys, type ShortcutId } from "@/dock/shortcuts";
import { designShortcutLines } from "@/side/artifacts/design-keys";
import { pdfShortcutLines } from "@/side/artifacts/pdf-keys";
import { sheetShortcutLines } from "@/side/artifacts/sheet-keys";
import { whiteboardShortcutLines } from "@/side/artifacts/whiteboard-keys";
import { SCM_KEYS } from "@/scm/scm-keys";

/* What the Keyboard shortcuts dialog lists (pure). The keys come from the tables that match them. */

export interface ShortcutLine {
  readonly label: string;
  readonly keys: ReadonlyArray<string>;
}
export interface ShortcutGroup {
  readonly title: string;
  readonly lines: ReadonlyArray<ShortcutLine>;
}

const line = (label: string, id: ShortcutId): ShortcutLine => ({ label, keys: shortcutKeys(id) });

/** Keys the panel in use reads itself (`chat-area`, `composer`): they are in no table. */
const own = (label: string, ...keys: string[]): ShortcutLine => ({ label, keys });

export const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    title: "General",
    lines: [
      line("Search and commands", "spotlight"),
      line("New thread", "new-tab"),
      line("Settings", "settings"),
      line("Show or hide the sidebar", "toggle-sidebar"),
      line("Show or hide the side panel", "toggle-side-panel"),
      line("Side panel at full width", "maximise-side-panel"),
      line("Go to the next area", "next-area"),
      line("Keyboard shortcuts", "shortcuts"),
    ],
  },
  {
    title: "Tabs",
    lines: [
      line("Next tab", "next-tab"),
      line("Previous tab", "previous-tab"),
      line("Close tab", "close-tab"),
      line("Reopen closed tab", "reopen-tab"),
      line("Split right", "split-right"),
      line("Split down", "split-down"),
      line("Move tab", "move-tab-left"),
    ],
  },
  {
    title: "Threads",
    lines: [
      { label: "Open one from the sidebar", keys: ["⌘", "1 – 9"] },
      line("Next thread", "next-thread"),
      line("Previous thread", "previous-thread"),
      line("Next one that needs you", "needs-you"),
      line("Rename", "rename-thread"),
      line("Pin or unpin", "pin-thread"),
      own("Find in thread", "⌘", "F"),
      own("Stop the agent", "Esc"),
    ],
  },
  {
    title: "Message",
    lines: [
      line("Write a message", "focus-composer"),
      line("Model", "choose-model"),
      line("Effort", "choose-effort"),
      line("Access", "choose-access"),
      line("Project", "choose-project"),
      line("Worktree on or off", "toggle-worktree"),
      own("New line", "⇧", "↵"),
    ],
  },
  {
    title: "Open",
    lines: [
      line("Board", "board"),
      line("Terminal", "terminal"),
      line("Changes", "changes"),
      line("File", "go-to-file"),
      line("Browser", "browser"),
      line("Git", "git"),
      line("Usage", "usage"),
    ],
  },
  {
    title: "Git",
    lines: [
      { label: "Fetch", keys: SCM_KEYS.fetch },
      { label: "Pull", keys: SCM_KEYS.pull },
      { label: "Push", keys: SCM_KEYS.push },
    ],
  },
  { title: "Design", lines: designShortcutLines() },
  { title: "Whiteboard", lines: whiteboardShortcutLines() },
  { title: "Spreadsheet", lines: sheetShortcutLines() },
  { title: "PDF", lines: pdfShortcutLines() },
];

/** The groups with only the lines whose words (or whose group's title) hold every word of `query`. */
export const filterShortcuts = (query: string, groups = SHORTCUT_GROUPS): ReadonlyArray<ShortcutGroup> => {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return groups;
  return groups
    .map((g) => ({ ...g, lines: g.lines.filter((l) => words.every((w) => `${g.title} ${l.label} ${l.keys.join("")}`.toLowerCase().includes(w))) }))
    .filter((g) => g.lines.length > 0);
};
