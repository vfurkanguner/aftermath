import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";

const DB_FILE = "aftermath.db";
const LAYOUT_ID = "main";
const POLL_MS = 100;
const DRAFT_KEY_PREFIX = "draft:";

export type Box = { x: number; y: number; width: number; height: number };
export type LayoutRow = { version: number; body: unknown; updatedAt: string };
export type MenuEntry = {
  label: string;
  role: string | null;
  /** The accelerator set in the template. */
  accelerator: string | null;
  /** macOS: the accelerator the system shows for the item (a role's default included). */
  userAccelerator: string | null;
};

/** The mounted chat panel showing `threadId` (only a visible panel is in the DOM). */
export const panelOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`);

export const tabOf = (page: Page, threadId: string): Locator =>
  page.locator(`[data-testid="dock-tab"][data-thread-id="${threadId}"]`);

/**
 * Opens Usage the way a person does: the status bar's "Used" chip, then its popover's "Open usage"
 * (`open-usage`). The sidebar has no usage entry (UI v3).
 */
export async function openUsageFromStatusBar(page: Page): Promise<void> {
  await page.getByTestId("status-bar").getByTestId("status-usage").click();
  await page.getByTestId("status-usage-popover").getByTestId("open-usage").click();
}

/** The tab of the single active panel. */
export const activeTab = (page: Page): Locator => page.locator('[data-testid="dock-tab"][data-active="true"]');

export const groupCount = (page: Page): Promise<number> => page.getByTestId("dock-group").count();
export const tabCount = (page: Page): Promise<number> => page.getByTestId("dock-tab").count();

/** Every mounted chat panel's box, keyed by thread id, or `draft:<n>` in DOM order. */
export async function panelBoxes(page: Page): Promise<Record<string, Box>> {
  const raw = await page.getByTestId("chat-panel").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return {
        threadId: el.getAttribute("data-thread-id"),
        box: { x: r.x, y: r.y, width: r.width, height: r.height },
      };
    }),
  );
  const out: Record<string, Box> = {};
  let drafts = 0;
  for (const p of raw) out[p.threadId ?? `${DRAFT_KEY_PREFIX}${++drafts}`] = p.box;
  return out;
}

/** Fills the panel's own composer and sends. */
export async function sendIn(panel: Locator, text: string): Promise<void> {
  await panel.getByTestId("composer-input").fill(text);
  await panel.getByTestId("composer-send").click();
}

/** The saved layout row, read-only; `null` before the first save (or before the DB exists). */
export function layoutRow(dataDir: string): LayoutRow | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  } catch {
    return null;
  }
  try {
    const row = db
      .prepare("SELECT version, body, updated_at AS updatedAt FROM layouts WHERE id = ?")
      .get(LAYOUT_ID) as { version: number; body: string; updatedAt: string } | undefined;
    if (row === undefined) return null;
    let body: unknown;
    try {
      body = JSON.parse(row.body);
    } catch {
      body = row.body;
    }
    return { version: row.version, body, updatedAt: row.updatedAt };
  } catch {
    // The layouts table may not exist yet while the server migrates.
    return null;
  } finally {
    db.close();
  }
}

/** Polls `layoutRow` until `predicate` holds; returns that row. */
export async function waitForSavedLayout(
  dataDir: string,
  predicate: (row: LayoutRow) => boolean,
  timeoutMs: number,
): Promise<LayoutRow> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = layoutRow(dataDir);
    if (row !== null && predicate(row)) return row;
    if (Date.now() > deadline) {
      const shape =
        row === null
          ? "no row"
          : `row keys ${JSON.stringify(Object.keys((row.body ?? {}) as object))}, dockview keys ${JSON.stringify(
              Object.keys(((row.body as { dockview?: object } | null)?.dockview ?? {}) as object),
            )}`;
      throw new Error(`no saved layout matched within ${timeoutMs} ms (${shape})`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Writes the `layouts` row directly. The app must be closed. */
export function writeLayoutBody(dataDir: string, body: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.prepare(
      `INSERT INTO layouts (id, version, body, updated_at) VALUES (?, 1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    ).run(LAYOUT_ID, body, new Date().toISOString());
  } finally {
    db.close();
  }
}

/** Deletes one thread (and, through its foreign keys, its rows). The app must be closed. */
export function deleteThreadRow(dataDir: string, threadId: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const result = db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
    expect(result.changes).toBe(1);
  } finally {
    db.close();
  }
}

/** The application menu, flattened. */
export function menuAccelerators(app: ElectronApplication): Promise<MenuEntry[]> {
  return app.evaluate(({ Menu }) => {
    const out: {
      label: string;
      role: string | null;
      accelerator: string | null;
      userAccelerator: string | null;
    }[] = [];
    const walk = (menu: ReturnType<typeof Menu.getApplicationMenu> | undefined): void => {
      if (!menu) return;
      for (const item of menu.items) {
        const user = (item as unknown as { userAccelerator?: unknown }).userAccelerator;
        out.push({
          label: item.label,
          role: item.role ?? null,
          accelerator: item.accelerator ?? null,
          userAccelerator: typeof user === "string" ? user : null,
        });
        walk(item.submenu);
      }
    };
    walk(Menu.getApplicationMenu());
    return out;
  });
}

export type DockCombo =
  | "Meta+Backslash"
  | "Meta+Shift+Backslash"
  | "Meta+KeyT"
  | "Meta+KeyW"
  | "Meta+KeyB"
  | "Meta+KeyJ"
  | "Meta+KeyA"
  | "Meta+KeyZ";

export async function press(page: Page, combo: DockCombo): Promise<void> {
  await page.keyboard.press(combo);
}
