import { shortcutKeys, type ShortcutId } from "@/dock/shortcuts";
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

export const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    title: "General",
    lines: [
      line("Search and commands", "spotlight"),
      line("New thread", "new-tab"),
      line("Settings", "settings"),
      line("Show or hide the sidebar", "toggle-sidebar"),
      line("Show or hide the side panel", "toggle-side-panel"),
    ],
  },
  {
    title: "Tabs",
    lines: [
      line("Close tab", "close-tab"),
      line("Reopen closed tab", "reopen-tab"),
      line("Split right", "split-right"),
      line("Split down", "split-down"),
      line("Move tab", "move-tab-left"),
    ],
  },
  { title: "Open", lines: [line("Board", "board"), line("Terminal", "terminal"), line("Usage", "usage")] },
  {
    title: "Git",
    lines: [
      { label: "Fetch", keys: SCM_KEYS.fetch },
      { label: "Pull", keys: SCM_KEYS.pull },
      { label: "Push", keys: SCM_KEYS.push },
    ],
  },
];

/** The groups with only the lines whose words (or whose group's title) hold every word of `query`. */
export const filterShortcuts = (query: string, groups = SHORTCUT_GROUPS): ReadonlyArray<ShortcutGroup> => {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return groups;
  return groups
    .map((g) => ({ ...g, lines: g.lines.filter((l) => words.every((w) => `${g.title} ${l.label} ${l.keys.join("")}`.toLowerCase().includes(w))) }))
    .filter((g) => g.lines.length > 0);
};
