import { BACKGROUND_DEFAULTS, type BackgroundState, NOTHING_RUNNING } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { buildTrayModel, confirmQuitText, decideQuit, MENU_TITLE_MAX, type QuitFacts, statusText, tooltipText } from "./tray-model.js";

const state = (patch: Partial<BackgroundState> = {}): BackgroundState => ({
  running: NOTHING_RUNNING,
  needsYou: 0,
  items: [],
  prefs: BACKGROUND_DEFAULTS,
  ...patch,
});
const running = (patch: Partial<BackgroundState["running"]>) => ({ ...NOTHING_RUNNING, ...patch });

describe("decideQuit", () => {
  const busy: QuitFacts = {
    allowed: true,
    trayShown: true,
    forced: false,
    state: { running: running({ cards: 1 }), prefs: BACKGROUND_DEFAULTS },
  };
  it("keeps the app while anything runs, whatever its kind", () => {
    for (const kind of ["cards", "chats", "tasks", "terminals", "merges", "jobs"] as const) {
      expect(decideQuit({ ...busy, state: { running: running({ [kind]: 1 }), prefs: BACKGROUND_DEFAULTS } })).toBe("background");
    }
  });
  it("quits with nothing running, or before the server said anything", () => {
    expect(decideQuit({ ...busy, state: { running: NOTHING_RUNNING, prefs: BACKGROUND_DEFAULTS } })).toBe("quit");
    expect(decideQuit({ ...busy, state: null })).toBe("quit");
  });
  it("quits for the update swap, a logout or the menu bar's Quit", () => {
    expect(decideQuit({ ...busy, forced: true })).toBe("quit");
  });
  it("quits a hidden E2E app, and one with no menu bar item to come back from", () => {
    expect(decideQuit({ ...busy, allowed: false })).toBe("quit");
    expect(decideQuit({ ...busy, trayShown: false })).toBe("quit");
  });
  it("quits when either switch is off", () => {
    for (const off of [{ showInMenuBar: false }, { keepRunning: false }]) {
      expect(decideQuit({ ...busy, state: { running: running({ cards: 1 }), prefs: { ...BACKGROUND_DEFAULTS, ...off } } })).toBe("quit");
    }
  });
});

describe("the texts", () => {
  it("say what runs and what waits", () => {
    expect(statusText(state())).toBe("Nothing running");
    expect(statusText(state({ running: running({ cards: 3 }), needsYou: 1 }))).toBe("3 cards running · 1 needs you");
    expect(statusText(state({ running: running({ cards: 1, chats: 2, terminals: 1 }), needsYou: 2 }))).toBe("1 card, 2 chats and 1 terminal running · 2 need you");
    expect(tooltipText(state())).toBe("Aftermath");
    expect(tooltipText(state({ running: running({ cards: 1, chats: 1 }), needsYou: 1 }))).toBe("Aftermath: 2 running · 1 needs you");
    expect(tooltipText(state({ needsYou: 1 }))).toBe("Aftermath: 1 needs you");
  });
  it("ask before stopping", () => {
    expect(confirmQuitText(running({ cards: 1 }))).toBe("1 agent is running. Quit and stop it?");
    expect(confirmQuitText(running({ cards: 1, chats: 1, tasks: 1 }))).toBe("3 agents are running. Quit and stop them?");
    expect(confirmQuitText(running({ cards: 1, terminals: 1 }))).toBe("1 agent and 1 terminal are running. Quit and stop them?");
  });
});

describe("buildTrayModel", () => {
  const ids = (s: BackgroundState) => buildTrayModel(s).menu.flatMap((m) => (m.kind === "item" ? [m.id] : []));
  it("has the fixed items, and the plain mark, with nothing waiting", () => {
    expect(ids(state())).toEqual(["open", "status", "new-chat", "settings", "updates", "quit"]);
    expect(buildTrayModel(state()).icon).toBe("template");
  });
  it("lists what needs the owner, each opening its chat or its card", () => {
    const model = buildTrayModel(
      state({
        needsYou: 7,
        items: [
          { title: "Export format", projectId: "p", threadId: "t", cardId: "c" },
          { title: "  ", projectId: "p", threadId: null, cardId: "c2" },
          { title: "x".repeat(200), projectId: "p", threadId: "t3", cardId: null },
        ],
      }),
    );
    expect(model.icon).toBe("attention");
    const needs = model.menu.flatMap((m) => (m.kind === "item" && /^needs-\d/.test(m.id) ? [m] : []));
    expect(needs.map((n) => n.action)).toEqual([
      { type: "open", target: { type: "focus-thread", projectId: "p", threadId: "t", cardId: "c" } },
      { type: "open", target: { type: "open-card", projectId: "p", cardId: "c2" } },
      { type: "open", target: { type: "focus-thread", projectId: "p", threadId: "t3", cardId: null } },
    ]);
    expect(needs[0]!.label).toBe("Export format");
    expect(needs[1]!.label).toBe("Untitled");
    expect(needs[2]!.label).toHaveLength(MENU_TITLE_MAX);
  });
});
