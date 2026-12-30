import { beforeAll, describe, expect, test, vi } from "vite-plus/test";

/*
 * From terminal has no sidebar entry (owner 2026-12-15): ⌘K's "From terminal" command opens it, and
 * only in the host owner's window (agent import's RPCs are owner-only; a paired non-owner never
 * sees it).
 */

const opened = vi.hoisted(() => ({ fromTerminal: 0 }));

vi.mock("@/dock/dock-store", () => ({
  boardShortcut: () => {},
  closeActivePanel: () => {},
  openDraft: () => {},
  openFromTerminal: () => {
    opened.fromTerminal += 1;
  },
  openSettings: () => {},
  openUsage: () => {},
  terminalShortcut: () => {},
  toggleActiveReview: () => {},
}));
vi.mock("@/shell/add-local-project", () => ({ addLocalProject: () => {}, newProjectFromFolders: () => {} }));
vi.mock("@/shell/shortcut-actions", () => ({ runAppShortcut: () => true }));
vi.mock("@/side/side-layout-store", () => ({ toggleLeft: () => {}, toggleRightWithFocus: () => {} }));
vi.mock("@/data/project-head", () => ({ peekProjectHead: () => null }));
vi.mock("@/settings/theme", () => ({ THEMES: [], getTheme: () => "graphite", setTheme: () => {} }));

let commands: typeof import("./commands");
beforeAll(async () => {
  commands = await import("./commands");
}, 60_000);

const ctx = (hostOwner: boolean | undefined) => ({
  activeProjectId: null,
  fallbackProjectId: "p1",
  activeKind: null,
  hasPanels: false,
  ...(hostOwner === undefined ? {} : { hostOwner }),
});

const ids = (query: string, hostOwner: boolean | undefined): string[] =>
  commands.matchCommands(query, ctx(hostOwner), Infinity).map((c) => c.id);

describe("⌘K From terminal", () => {
  test("the owner's window lists it, and it opens the From terminal panel", () => {
    expect(ids("", true)).toContain("open-from-terminal");
    expect(ids("From terminal", true)[0]).toBe("open-from-terminal");
    const command = commands.COMMANDS.find((c) => c.id === "open-from-terminal")!;
    expect(command.title).toBe("From terminal");
    command.run(ctx(true));
    expect(opened.fromTerminal).toBe(1);
  });

  test("a paired non-owner never sees it, and an unknown owner reads as not", () => {
    expect(ids("", false)).not.toContain("open-from-terminal");
    expect(ids("From terminal", false)).not.toContain("open-from-terminal");
    expect(ids("From terminal", undefined)).not.toContain("open-from-terminal");
  });
});
