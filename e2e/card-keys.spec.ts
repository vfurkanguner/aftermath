// Card keys (owner 2026-12-15, "AFT-1"): every card has its project's key and a number that
// increments per project and is never reused; existing cards are numbered by migration 0081.
//
// How this can fail (written before the code):
// - a new project gets no key, or a new card no number (no "KEY-n" on the board or in the drawer);
// - a deleted card's number is given to the next card;
// - the backfill numbers a database's cards in insert order instead of creation order, or 0081
//   does not run again cleanly on a database it was undone from;
// - a renamed project key is refused, or the cards keep the old key;
// - the board menu's "Card key…" dialog does not show the key, accepts an invalid one, or its
//   saved key does not reach the board card and the drawer;
// - searching "KEY-n" does not find (and open) that card.
//
// Everything is the real app (no agent turn is started); evidence holds ids, keys and numbers.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, rpcCard, workspace } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { openSpotlight, spotlightInput } from "./helpers/spotlight";
import { disposeP13, newP13Tracker, p13, relaunchP13, setupP13, UI_MS, closeP13 } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const DB_FILE = "aftermath.db";

type KeyedCard = { id: string; title: string; key?: string };
const keysOf = async (e: { page: Parameters<typeof boardSnapshot>[0]; projectId: string }) =>
  Object.fromEntries(((await boardSnapshot(e.page, e.projectId)).cards as unknown as KeyedCard[]).map((c) => [c.title, c.key]));
const projectKeyOf = async (page: Parameters<typeof workspace>[0], projectId: string) =>
  ((await workspace(page)).projects.find((p) => p.project.id === projectId)?.project as { cardKey?: string } | undefined)?.cardKey;

/** Undoes 0081 alone (its indexes, its columns, its ledger row), as a database from before it. */
const undo0081 = (dataDir: string): void => {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("DROP INDEX IF EXISTS cards_project_number");
    db.exec("DROP INDEX IF EXISTS projects_card_key");
    db.exec('ALTER TABLE cards DROP COLUMN "number"');
    db.exec('ALTER TABLE projects DROP COLUMN "card_key"');
    db.exec('ALTER TABLE projects DROP COLUMN "next_card_number"');
    db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= 81").run();
  } finally {
    db.close();
  }
};

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("card-keys-new-cards-numbered-never-reused-and-backfilled-in-creation-order", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr);
  const key = await projectKeyOf(e.page, e.projectId);
  expect(key).toMatch(/^[A-Z][A-Z0-9]{1,9}$/);

  // New cards: KEY-1, KEY-2, KEY-3, shown on the board card.
  const first = await rpcCard(e.page, e.projectId, "keys first", { column: "backlog" });
  const second = await rpcCard(e.page, e.projectId, "keys second", { column: "backlog" });
  const third = await rpcCard(e.page, e.projectId, "keys third", { column: "backlog" });
  expect([first, second, third].map((c) => (c as KeyedCard).key)).toEqual([`${key}-1`, `${key}-2`, `${key}-3`]);
  await expect(card(e.page, "keys second").getByTestId("card-key")).toHaveText(`${key}-2`, { timeout: UI_MS });

  // A deleted card's number is never given again.
  expect((await rawRpc(e.page, "DeleteCard", { cardId: third.id })).ok).toBe(true);
  const fourth = await rpcCard(e.page, e.projectId, "keys fourth", { column: "backlog" });
  expect((fourth as KeyedCard).key).toBe(`${key}-4`);

  // The drawer's header shows the key.
  await card(e.page, "keys fourth").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", fourth.id, { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-card-key")).toHaveText(`${key}-4`, { timeout: UI_MS });
  await screenshot(e.page, "card-keys", "drawer");
  await e.page.keyboard.press("Escape");
  evidence("card-keys-created", { key, first: first.id, second: second.id, deleted: third.id, fourth: fourth.id });

  // The backfill: a database from before 0081, its cards' creation order the reverse of their
  // insert order. 0081 numbers them by created_at.
  await closeP13(tr, e);
  undo0081(e.dataDir);
  {
    const db = new DatabaseSync(join(e.dataDir, DB_FILE));
    try {
      db.prepare("UPDATE cards SET created_at = ? WHERE id = ?").run("2026-01-03T00:00:00.000Z", first.id);
      db.prepare("UPDATE cards SET created_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", second.id);
      db.prepare("UPDATE cards SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", fourth.id);
    } finally {
      db.close();
    }
  }
  e = await relaunchP13(tr, e);
  const backfilledKey = await projectKeyOf(e.page, e.projectId);
  expect(backfilledKey).toBe(key);
  expect(await keysOf(e)).toEqual({
    "keys fourth": `${key}-1`,
    "keys second": `${key}-2`,
    "keys first": `${key}-3`,
  });
  // The sequence goes on past the backfill.
  const fifth = await rpcCard(e.page, e.projectId, "keys fifth", { column: "backlog" });
  expect((fifth as KeyedCard).key).toBe(`${key}-4`);
  await screenshot(e.page, "card-keys", "board-backfilled");
  evidence("card-keys-backfilled", await keysOf(e));
});

test("card-keys-search-opens-the-card-and-a-renamed-project-key-follows", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const key = (await projectKeyOf(e.page, e.projectId))!;
  await rpcCard(e.page, e.projectId, "search one", { column: "backlog" });
  const two = await rpcCard(e.page, e.projectId, "search two", { column: "backlog" });

  // The server's search: the key (any case) is the first card hit.
  const found = await rawRpc(e.page, "Search", { query: `${key.toLowerCase()}-2`, kinds: ["card"], projectId: null });
  expect(found.ok).toBe(true);
  const hits = (found as { value: { hits: { id: string; kind: string }[] } }).value.hits;
  expect(hits[0]).toMatchObject({ kind: "card", id: two.id });

  // Spotlight: typing the key opens that card's drawer.
  await openSpotlight(e.page);
  await spotlightInput(e.page).fill(`${key}-2`);
  // The card's row names it by its key: the server's exact hit (or the local key row before it
  // arrives). Wait for the exact hit, the first card row, then pick it.
  const keyRow = e.page.getByTestId("spotlight-group-card").getByTestId("spotlight-item").first();
  await expect(keyRow).toContainText(`${key}-2`, { timeout: UI_MS });
  await keyRow.click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", two.id, { timeout: UI_MS });
  await screenshot(e.page, "card-keys", "search-opened");
  await e.page.keyboard.press("Escape");

  // The project key: invalid and taken keys are refused; a new one renames every card's key.
  const invalid = await rawRpc(e.page, "SetProjectKey", { projectId: e.projectId, key: "1x" });
  expect(invalid).toEqual({ ok: false, tag: "ProjectKeyRefused" });
  const renamed = await rawRpc(e.page, "SetProjectKey", { projectId: e.projectId, key: "zz" });
  expect(renamed.ok).toBe(true);
  expect((renamed as { value: { cardKey?: string } }).value.cardKey).toBe("ZZ");
  expect(await keysOf(e)).toEqual({ "search one": "ZZ-1", "search two": "ZZ-2" });
  await expect(card(e.page, "search two").getByTestId("card-key")).toHaveText("ZZ-2", { timeout: UI_MS });
  evidence("card-keys-search", { key, two: two.id, renamed: "ZZ" });
});

test("card-keys-edit-the-project-key-in-the-board-menu", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr);
  const key = (await projectKeyOf(e.page, e.projectId))!;
  const made = await rpcCard(e.page, e.projectId, "edit key card", { column: "backlog" });
  await expect(card(e.page, "edit key card").getByTestId("card-key")).toHaveText(`${key}-1`, { timeout: UI_MS });

  // The board's `…` menu › Card key…: the dialog shows the project's key.
  await e.page.getByTestId("board-menu").click();
  await e.page.getByTestId("board-card-key-open").click();
  const dialog = e.page.getByTestId("board-card-key-settings");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  const input = dialog.getByTestId("card-key-settings-key");
  await expect(input).toHaveValue(key);

  // An invalid key is refused with its reason; nothing changes.
  await input.fill("1x");
  await dialog.getByTestId("card-key-settings-save").click();
  await expect(dialog.getByTestId("card-key-settings-note")).toHaveText("Use 2–10 letters or digits, starting with a letter");
  expect(await projectKeyOf(e.page, e.projectId)).toBe(key);

  // A valid one (typed lowercase) is saved uppercase.
  await input.fill("kx");
  await expect(input).toHaveValue("KX");
  await dialog.getByTestId("card-key-settings-save").click();
  await expect(dialog.getByTestId("card-key-settings-note")).toHaveText("Saved.", { timeout: UI_MS });
  await screenshot(e.page, "card-keys", "key-dialog-saved");
  await e.page.keyboard.press("Escape");
  await expect(dialog).toBeHidden({ timeout: UI_MS });

  // The card keeps its number under the new key: on the board, in the drawer, for the tools.
  await expect(card(e.page, "edit key card").getByTestId("card-key")).toHaveText("KX-1", { timeout: UI_MS });
  await card(e.page, "edit key card").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toHaveAttribute("data-card-id", made.id, { timeout: UI_MS });
  await expect(drawer.getByTestId("drawer-card-key")).toHaveText("KX-1", { timeout: UI_MS });
  await e.page.keyboard.press("Escape");
  expect(await projectKeyOf(e.page, e.projectId)).toBe("KX");
  // A new card goes on with the project's sequence.
  const next = await rpcCard(e.page, e.projectId, "edit key next", { column: "backlog" });
  expect((next as KeyedCard).key).toBe("KX-2");
  evidence("card-keys-edit", { from: key, to: "KX", card: made.id });
});
