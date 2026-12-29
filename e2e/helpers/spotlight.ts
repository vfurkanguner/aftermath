import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { UI_MS } from "./phase10";

/*
 * Phase 10's Spotlight helpers: open and close with ⌘K, type, read groups and rows, select a row by
 * keyboard, and the command-effect table (preflight F10). Testids are the plan's Global
 * Constraints: `spotlight[data-state]`, `spotlight-input`, `spotlight-group-<kind|command>`,
 * `spotlight-item`, `spotlight-scope-project`, `spotlight-indexing`, `spotlight-files-truncated`,
 * `spotlight-empty`, `open-spotlight`; command rows carry `data-command-id` and, when they have
 * one, `data-shortcut="<ShortcutId>"`.
 */

export const SPOTLIGHT_KEY = "Meta+KeyK";
/** Group testid suffixes: the server kinds, the command group, T11's bookmarks group. */
export const GROUPS = { thread: "thread", turn: "turn", card: "card", file: "file", command: "command", bookmarks: "bookmarks" } as const;
const MAX_ARROWS = 60;

export const spotlight = (page: Page): Locator => page.getByTestId("spotlight");
export const spotlightOpen = (page: Page): Locator => page.locator('[data-testid="spotlight"][data-state="open"]');
export const spotlightInput = (page: Page): Locator => page.getByTestId("spotlight-input");
export const group = (page: Page, kind: string): Locator => page.getByTestId(`spotlight-group-${kind}`);
export const itemsOf = (page: Page, kind: string): Locator => group(page, kind).getByTestId("spotlight-item");
/** The recent-threads group of an empty query: a dedicated testid or the thread group. */
export const recentGroup = (page: Page): Locator =>
  page.locator('[data-testid="spotlight-group-recent"], [data-testid="spotlight-group-thread"]').first();

/** ⌘K, then the open dialog with its input focused. */
export async function openSpotlight(page: Page): Promise<void> {
  await page.keyboard.press(SPOTLIGHT_KEY);
  await expect(spotlightOpen(page)).toBeVisible({ timeout: UI_MS });
  await expect(spotlightInput(page)).toBeFocused();
}

/**
 * Escape, then wait until focus has been given back: the dialog is unmounted (data-state goes
 * "closed" first, a frame or two earlier), and Radix's FocusScope restores focus in a timeout it
 * starts on unmount, so one more macrotask has to run. Reading document.activeElement any earlier
 * races the restore (spotlight-keyboard read <body> in 6 of 7 runs).
 */
export async function closeSpotlight(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(spotlightOpen(page)).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("spotlight")).toHaveCount(0, { timeout: UI_MS });
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

/** Replaces the query (select-all + type, like a user) and waits past the debounce. */
export async function typeQuery(page: Page, query: string): Promise<void> {
  const input = spotlightInput(page);
  await input.press("Meta+A");
  await input.press("Backspace");
  if (query !== "") await input.pressSequentially(query);
}

/** Every group testid shown, in DOM order. */
export function groupsShown(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="spotlight-group-"]').evaluateAll((els) => els.map((e) => (e.getAttribute("data-testid") ?? "").slice("spotlight-group-".length)));
}

export type ItemView = { text: string; marks: string[]; selected: boolean; commandId: string | null; shortcut: string | null };

export function itemViews(scope: Locator): Promise<ItemView[]> {
  return scope.getByTestId("spotlight-item").evaluateAll((els) =>
    els.map((e) => ({
      text: (e.textContent ?? "").replace(/\s+/g, " ").trim(),
      marks: Array.from(e.querySelectorAll("mark")).map((m) => (m.textContent ?? "").trim()),
      selected: e.getAttribute("data-selected") === "true" || e.getAttribute("aria-selected") === "true",
      commandId: e.getAttribute("data-command-id"),
      shortcut: e.getAttribute("data-shortcut"),
    })),
  );
}

/** Moves cmdk's selection with ↓ (from the top) until `target` is selected; throws if it never is. */
export async function selectByKeyboard(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Home").catch(() => undefined);
  for (let i = 0; i < MAX_ARROWS; i++) {
    const selected = await target.evaluate((e) => e.getAttribute("data-selected") === "true" || e.getAttribute("aria-selected") === "true");
    if (selected) return;
    await page.keyboard.press("ArrowDown");
  }
  throw new Error("the target row was never selected by ↓");
}

// ---------------------------------------------------------------- commands (preflight F10)

/** One dock shortcut: the key the test presses for a `data-shortcut` id. */
export const SHORTCUT_KEYS: Readonly<Record<string, string>> = {
  "split-right": "Meta+Backslash",
  "split-down": "Meta+Shift+Backslash",
  "new-tab": "Meta+KeyT",
  "close-tab": "Meta+KeyW",
  terminal: "Meta+KeyJ",
  usage: "Meta+KeyU",
  board: "Meta+KeyB",
  settings: "Meta+Comma",
  spotlight: SPOTLIGHT_KEY,
};

/** What a command does, observed from outside: prepare the state, then check the effect. */
export type CommandEffect = {
  /** Brings the app to a state where the effect is observable (e.g. closes the panel it opens). */
  prepare: (ctx: EffectContext) => Promise<void>;
  /** Snapshot before the command runs. */
  before: (ctx: EffectContext) => Promise<number>;
  /** Passes when the command had its effect, given the snapshot. */
  check: (ctx: EffectContext, before: number) => Promise<void>;
  /** Puts the app back (closes what the command opened). */
  undo: (ctx: EffectContext) => Promise<void>;
};
export type EffectContext = { page: Page; app: ElectronApplication };

const tabsOfKind = (page: Page, kind: string): Locator => page.locator(`[data-testid="dock-tab"][data-kind="${kind}"]`);
const count = (l: Locator) => l.count();

/** Closes every tab of `kind` with its close button (hovered first: it may show on hover only). */
export async function closeTabsOfKind(page: Page, kind: string): Promise<void> {
  for (let i = 0; i < 10 && (await tabsOfKind(page, kind).count()) > 0; i++) {
    const tab = tabsOfKind(page, kind).first();
    await tab.hover();
    await tab.getByTestId("dock-tab-close").click();
  }
  await expect(tabsOfKind(page, kind)).toHaveCount(0, { timeout: UI_MS });
}

const panelEffect = (kind: string, panelTestId: string): CommandEffect => ({
  prepare: async ({ page }) => closeTabsOfKind(page, kind),
  before: async ({ page }) => count(tabsOfKind(page, kind)),
  check: async ({ page }) => {
    await expect(page.getByTestId(panelTestId).first()).toBeVisible({ timeout: UI_MS });
    await expect(tabsOfKind(page, kind)).toHaveCount(1);
  },
  undo: async ({ page }) => closeTabsOfKind(page, kind),
});

const splitEffect: CommandEffect = {
  prepare: async () => undefined,
  before: async ({ page }) => page.getByTestId("dock-group").count(),
  check: async ({ page }, before) => expect(page.getByTestId("dock-group")).toHaveCount(before + 1, { timeout: UI_MS }),
  undo: async ({ page }) => page.keyboard.press("Meta+KeyW"),
};

const newTabEffect: CommandEffect = {
  prepare: async () => undefined,
  before: async ({ page }) => page.getByTestId("dock-tab").count(),
  check: async ({ page }, before) => expect(page.getByTestId("dock-tab")).toHaveCount(before + 1, { timeout: UI_MS }),
  undo: async ({ page }) => page.keyboard.press("Meta+KeyW"),
};

const closeTabEffect: CommandEffect = {
  prepare: async ({ page }) => {
    // A draft tab to close, active: ⌘T opens one, or brings back the untouched draft already open
    // (a new chat is never stacked on an untouched one).
    await page.keyboard.press("Meta+KeyT");
    await expect(page.locator('[data-testid="dock-tab"][data-active="true"]')).not.toHaveAttribute("data-thread-id", /.+/, {
      timeout: UI_MS,
    });
  },
  before: async ({ page }) => page.getByTestId("dock-tab").count(),
  check: async ({ page }, before) => expect(page.getByTestId("dock-tab")).toHaveCount(before - 1, { timeout: UI_MS }),
  undo: async () => undefined,
};

const reviewEffect: CommandEffect = {
  prepare: async () => undefined,
  before: async ({ page }) => page.getByTestId("review-pane").count(),
  check: async ({ page }, before) => expect(page.getByTestId("review-pane")).toHaveCount(before > 0 ? 0 : 1, { timeout: UI_MS }),
  undo: async () => undefined,
};

const addProjectEffect: CommandEffect = {
  prepare: async ({ app }) => {
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { __amDialogs?: number };
      g.__amDialogs = g.__amDialogs ?? 0;
      dialog.showOpenDialog = (async () => {
        g.__amDialogs = (g.__amDialogs ?? 0) + 1;
        return { canceled: true, filePaths: [] };
      }) as never;
    });
  },
  before: async ({ app }) => app.evaluate(() => (globalThis as unknown as { __amDialogs?: number }).__amDialogs ?? 0),
  check: async ({ app }, before) =>
    expect.poll(() => app.evaluate(() => (globalThis as unknown as { __amDialogs?: number }).__amDialogs ?? 0), { timeout: UI_MS }).toBe(before + 1),
  undo: async () => undefined,
};

/** Settings is a modal (no dock tab): it opens; undo closes it with Escape. */
const settingsModal = (page: Page) => page.getByTestId("settings-panel");
const settingsEffect: CommandEffect = {
  prepare: async ({ page }) => {
    if ((await settingsModal(page).count()) > 0) await page.keyboard.press("Escape");
    await expect(settingsModal(page)).toHaveCount(0, { timeout: UI_MS });
  },
  before: async () => 0,
  check: async ({ page }) => expect(settingsModal(page)).toBeVisible({ timeout: UI_MS }),
  undo: async ({ page }) => {
    await page.keyboard.press("Escape");
    await expect(settingsModal(page)).toHaveCount(0, { timeout: UI_MS });
  },
};

const spotlightEffect: CommandEffect = {
  prepare: async () => undefined,
  before: async () => 0,
  check: async ({ page }) => expect(spotlightOpen(page)).toBeVisible({ timeout: UI_MS }),
  undo: async ({ page }) => closeSpotlight(page),
};

/** The side toggles: the element's `data-open` flips; undo clicks the toggle button back. */
const sideToggleEffect = (elementTestId: string, toggleTestId: string): CommandEffect => ({
  prepare: async () => undefined,
  before: async ({ page }) => ((await page.getByTestId(elementTestId).getAttribute("data-open")) === "true" ? 1 : 0),
  check: async ({ page }, before) =>
    expect(page.getByTestId(elementTestId)).toHaveAttribute("data-open", before === 1 ? "false" : "true", { timeout: UI_MS }),
  undo: async ({ page }) => page.getByTestId(toggleTestId).click(),
});

/** A tool of the side panel: its tab shows there; undo closes the panel. */
const sideToolEffect = (selector: string): CommandEffect => ({
  prepare: async () => undefined,
  before: async () => 0,
  check: async ({ page }) => expect(page.locator(`#side-panel ${selector}`).first()).toBeVisible({ timeout: UI_MS }),
  undo: async ({ page }) => {
    await page.keyboard.press("Escape");
    if ((await page.getByTestId("side-panel").getAttribute("data-open")) === "true") await page.getByTestId("toggle-side-panel").click();
  },
});

/** Something that opens over the page and goes with Escape. */
const overlayEffect = (testId: string): CommandEffect => ({
  prepare: async () => undefined,
  before: async () => 0,
  check: async ({ page }) => expect(page.getByTestId(testId)).toBeVisible({ timeout: UI_MS }),
  undo: async ({ page }) => {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(testId)).toHaveCount(0, { timeout: UI_MS });
  },
});

const pinnedRows = (page: Page) => page.locator('[data-testid="thread-row"][data-pinned="true"]');
const pinEffect: CommandEffect = {
  prepare: async () => undefined,
  before: async ({ page }) => pinnedRows(page).count(),
  check: async ({ page }, before) => expect(pinnedRows(page)).toHaveCount(before > 0 ? before - 1 : 1, { timeout: UI_MS }),
  undo: async () => undefined,
};

/** Effects by `ShortcutId` (a command row's `data-shortcut`). */
export const SHORTCUT_EFFECTS: Readonly<Record<string, CommandEffect>> = {
  "split-right": splitEffect,
  "split-down": splitEffect,
  "new-tab": newTabEffect,
  "close-tab": closeTabEffect,
  terminal: panelEffect("terminal", "terminal-panel"),
  usage: panelEffect("usage", "usage-panel"),
  board: panelEffect("board", "board-panel"),
  settings: settingsEffect,
  spotlight: spotlightEffect,
  "toggle-sidebar": sideToggleEffect("sidebar", "toggle-sidebar"),
  "toggle-side-panel": sideToggleEffect("side-panel", "toggle-side-panel"),
};

/**
 * Commands without a shortcut, matched by id (exact or contained) or, as a fallback, by title.
 * An enabled row matching none of these and carrying no known `data-shortcut` fails the test
 * (F10: "failing on any unmapped id").
 */
export const COMMAND_EFFECTS: ReadonlyArray<{ ids: readonly string[]; title: RegExp; effect: CommandEffect }> = [
  { ids: ["new-chat", "new-daily-chat", "new-thread", "new-draft"], title: /^new thread$/i, effect: newTabEffect },
  { ids: ["new-chat-worktree", "new-worktree-chat", "worktree-chat"], title: /new thread in a worktree/i, effect: newTabEffect },
  { ids: ["open-git"], title: /^open git$/i, effect: panelEffect("scm", "scm-panel") },
  { ids: ["open-changes"], title: /^open changes$/i, effect: sideToolEffect('[data-testid="changes-tab"]') },
  { ids: ["go-to-file"], title: /^go to file$/i, effect: sideToolEffect('[data-testid="editor-tab"]') },
  { ids: ["open-browser"], title: /^open browser$/i, effect: sideToolEffect('[data-testid="browser-tab"]') },
  { ids: ["needs-you"], title: /needs you$/i, effect: overlayEffect("sidebar-needs-you-popover") },
  { ids: ["rename-thread"], title: /^rename thread$/i, effect: overlayEffect("rename-tab-dialog") },
  { ids: ["pin-thread"], title: /^pin or unpin thread$/i, effect: pinEffect },
  { ids: ["choose-model"], title: /^choose a model$/i, effect: overlayEffect("agent-model-menu") },
  { ids: ["keyboard-shortcuts"], title: /^keyboard shortcuts$/i, effect: overlayEffect("keyboard-shortcuts") },
  { ids: ["open-board", "board"], title: /board/i, effect: SHORTCUT_EFFECTS.board! },
  { ids: ["open-usage", "usage"], title: /usage/i, effect: SHORTCUT_EFFECTS.usage! },
  { ids: ["open-settings", "settings"], title: /settings/i, effect: SHORTCUT_EFFECTS.settings! },
  // Before "New terminal": its title /terminal/i would take this one too.
  { ids: ["open-from-terminal"], title: /^from terminal$/i, effect: panelEffect("from-terminal", "from-terminal-panel") },
  { ids: ["new-terminal", "terminal", "open-terminal"], title: /terminal/i, effect: SHORTCUT_EFFECTS.terminal! },
  { ids: ["split-right"], title: /split right/i, effect: splitEffect },
  { ids: ["split-down"], title: /split down/i, effect: splitEffect },
  { ids: ["close-tab"], title: /close tab/i, effect: closeTabEffect },
  { ids: ["new-tab"], title: /new tab/i, effect: newTabEffect },
  { ids: ["toggle-review", "toggle-review-pane", "review"], title: /review pane/i, effect: reviewEffect },
  { ids: ["add-project"], title: /add project/i, effect: addProjectEffect },
  { ids: ["new-project-folders"], title: /^new project from several folders$/i, effect: overlayEffect("new-project") },
  { ids: ["toggle-sidebar"], title: /toggle sidebar/i, effect: SHORTCUT_EFFECTS["toggle-sidebar"]! },
  { ids: ["toggle-side-panel"], title: /toggle side panel/i, effect: SHORTCUT_EFFECTS["toggle-side-panel"]! },
  // Every theme in `apps/web/src/settings/theme.ts` (Spotlight lists one command per theme).
  ...(["graphite", "onyx", "charcoal", "stone", "midnight", "ember", "forest", "daylight", "mist", "sage"] as const).map((theme) => ({
    ids: [`theme-${theme}`],
    title: new RegExp(`^theme: ${theme}$`, "i"),
    effect: themeEffect(theme),
  })),
];

/** A "Theme: X" command: the root carries `data-theme="x"` after it (the active theme is never listed). */
function themeEffect(theme: string): CommandEffect {
  const current = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme ?? "");
  return {
    prepare: async () => undefined,
    before: async ({ page }) => {
      expect(await current(page), "a theme command is listed only while another theme is on").not.toBe(theme);
      return 0;
    },
    check: async ({ page }) => {
      await expect.poll(() => current(page), { timeout: UI_MS }).toBe(theme);
    },
    undo: async () => undefined,
  };
}

/** The effect of one command row, or `null` when it is unmapped. */
export function effectOf(row: { commandId: string | null; shortcut: string | null; text: string }): CommandEffect | null {
  if (row.shortcut !== null && SHORTCUT_EFFECTS[row.shortcut] !== undefined) return SHORTCUT_EFFECTS[row.shortcut]!;
  const id = row.commandId ?? "";
  const byId = COMMAND_EFFECTS.find((c) => c.ids.includes(id));
  if (byId !== undefined) return byId.effect;
  const byTitle = COMMAND_EFFECTS.find((c) => c.title.test(row.text));
  return byTitle?.effect ?? null;
}

/**
 * Opens From terminal (owner 2026-12-15: it has no rail entry): the Home screen's "N sessions from
 * your terminal · Open" row when the empty dock shows it, else its ⌘K command. Waits for the panel.
 */
export async function openFromTerminal(page: Page): Promise<Locator> {
  const home = page.getByTestId("home-terminal");
  if (await home.isVisible().catch(() => false)) {
    await home.click();
  } else {
    await openSpotlight(page);
    await typeQuery(page, "From terminal");
    const item = page.locator('[data-testid="spotlight-item"][data-command-id="open-from-terminal"]');
    await expect(item).toBeVisible({ timeout: UI_MS });
    await item.click();
  }
  const panel = page.getByTestId("from-terminal-panel");
  await expect(panel.first()).toBeVisible({ timeout: UI_MS });
  return panel;
}
