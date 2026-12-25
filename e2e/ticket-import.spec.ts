// Ticket import (owner request 2026-12-14): Jira and Linear tickets come onto the board from a CSV
// export, one way and one shot, and the board shows every source's cards. Since the 2026-12-14
// design sync they come in through one Import button that asks which tracker first (no source
// chips). On the real built app.
//
// How this can fail (written before the code):
// - Import opens nothing, does not ask which tracker, or the dialog takes the other tracker's CSV;
// - the preview misses a row (a quoted multiline description splits it), or Import sends nothing;
// - the cards come without their key or their source, or land outside Backlog / To do;
// - a re-import of the same file duplicates the cards instead of updating them;
// - an imported description is rendered as HTML instead of plain text.
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { card } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

const fixture = (name: string): string =>
  fileURLToPath(new URL(`../apps/web/src/board/import/fixtures/${name}`, import.meta.url));

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("ticket-import-from-the-import-button-and-reimport-without-duplicates", async () => {
  test.setTimeout(150_000);
  const e = await setupP13(tr);
  const page = e.page;
  const dialog = page.getByTestId("ticket-import");
  const backlogCards = page.getByTestId("board-column").and(page.locator('[data-column="backlog"]')).locator('[data-testid="board-card"]');

  // Import asks which tracker: Jira or Linear, each with its logo.
  const openImport = async (tracker: "jira" | "linear") => {
    await page.getByTestId("board-import").click();
    const menu = page.getByTestId("board-import-menu");
    await expect(menu).toBeVisible({ timeout: UI_MS });
    await expect(menu.getByTestId("board-import-source")).toHaveText(["Jira", "Linear"]);
    await menu.getByTestId("board-import-source").and(page.locator(`[data-source="${tracker}"]`)).click();
    await expect(dialog).toBeVisible({ timeout: UI_MS });
    await expect(dialog).toHaveAttribute("data-tracker", tracker);
  };

  const importFile = async (tracker: "jira" | "linear", name: string, expectFormat: string, expectRows: number) => {
    await openImport(tracker);
    await dialog.getByTestId("ticket-import-file").setInputFiles(fixture(name));
    await expect(dialog.getByTestId("ticket-import-format")).toHaveText(expectFormat, { timeout: UI_MS });
    await expect(dialog.getByTestId("ticket-import-row")).toHaveCount(expectRows);
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(tracker === "jira" ? "Import from Jira" : "Import from Linear");
    await screenshot(page, "ticket-import-from-the-import-button-and-reimport-without-duplicates", `preview-${tracker}`);
    await dialog.getByTestId("ticket-import-submit").click();
    const summary = dialog.getByTestId("ticket-import-summary");
    await expect(summary).toBeVisible({ timeout: UI_MS });
    const text = (await summary.textContent()) ?? "";
    await dialog.getByTestId("ticket-import-done").click();
    await expect(dialog).toBeHidden({ timeout: UI_MS });
    return text;
  };

  // Jira: four tickets, one with a quoted multiline description, all checked, into Backlog.
  // No source chips on the board: one Import button.
  await expect(page.getByTestId("board-source")).toHaveCount(0);
  await screenshot(page, "ticket-import-from-the-import-button-and-reimport-without-duplicates", "import-button");

  // Where that tracker's export is; a file that is no export is refused, and says so.
  await openImport("jira");
  await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("Import tickets");
  await expect(dialog.getByTestId("ticket-import-where")).toHaveText([/Jira.*Issues › Export › CSV/]);
  await screenshot(page, "ticket-import-from-the-import-button-and-reimport-without-duplicates", "drop");
  await dialog.getByTestId("ticket-import-file").setInputFiles({ name: "notes.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") });
  await expect(dialog.getByTestId("ticket-import-error")).toBeVisible({ timeout: UI_MS });
  await expect(dialog.getByTestId("ticket-import-submit")).toHaveCount(0);
  await dialog.getByTestId("ticket-import-cancel").click();
  await expect(dialog).toBeHidden({ timeout: UI_MS });

  expect(await importFile("jira", "jira-export.csv", "jira-export.csv, 4 tickets", 4)).toBe("4 added, 0 updated, 0 skipped");
  const login = card(page, "Login button does nothing on Safari");
  await expect(login).toBeVisible({ timeout: UI_MS });
  await expect(login.getByTestId("card-ref")).toHaveText("ATT-101");
  await expect(login.getByTestId("card-source")).toHaveAttribute("data-source", "jira");
  await expect(backlogCards).toHaveCount(4);

  // Linear: three more, with their logo and key.
  expect(await importFile("linear", "linear-export.csv", "linear-export.csv, 3 tickets", 3)).toBe("3 added, 0 updated, 0 skipped");
  const crash = card(page, "Crash when opening an empty board");
  await expect(crash.getByTestId("card-ref")).toHaveText("ENG-42");
  await expect(crash.getByTestId("card-source")).toHaveAttribute("data-source", "linear");
  await expect(backlogCards).toHaveCount(7);

  // The same Jira file again: updated, never duplicated.
  expect(await importFile("jira", "jira-export.csv", "jira-export.csv, 4 tickets", 4)).toBe("0 added, 4 updated, 0 skipped");
  await expect(backlogCards).toHaveCount(7);
  await expect(page.locator('[data-testid="board-card"]').filter({ hasText: "ATT-101" })).toHaveCount(1);

  // The drawer: the ticket's key, and its description as plain text (the export's <b> is no tag).
  await login.click();
  const drawer = page.getByTestId("card-drawer");
  await expect(drawer.getByTestId("drawer-ticket")).toContainText("ATT-101", { timeout: UI_MS });
  const description = drawer.getByTestId("drawer-description-plain");
  await expect(description).toContainText('2. Click "Sign in"');
  await expect(description).toContainText("Blocks the release");
  await expect(description.locator("b, strong, script")).toHaveCount(0);
});

// A ticket that comes with its link (an agent passes `sourceUrl`; CSV exports carry none): the
// card shows the key, the drawer links the ticket's page, and a script link never survives.
test("ticket-import-link-in-drawer-and-to-do-column", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const page = e.page;
  const exit = await rawRpc(page, "ImportTickets", {
    projectId: e.projectId,
    column: "todo",
    tickets: [
      { source: "linear", key: "eng-77", url: "https://linear.app/acme/issue/ENG-77", title: "Linked ticket", priority: "Urgent", labels: ["Bug"] },
      { source: "jira", key: "ATT-78", url: "javascript:alert(1)", title: "No script link" },
    ],
  });
  expect(exit.ok).toBe(true);
  if (exit.ok) expect(exit.value).toEqual({ added: ["ENG-77", "ATT-78"], updated: [], skipped: [] });

  // Into To do, as asked; the key on the card.
  const linked = card(page, "Linked ticket");
  await expect(linked).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("board-column").and(page.locator('[data-column="todo"]')).getByText("Linked ticket")).toBeVisible();
  await expect(linked.getByTestId("card-ref")).toHaveText("ENG-77");
  await expect(linked.getByTestId("card-source")).toHaveAttribute("data-source", "linear");

  // The drawer links the ticket's page.
  await linked.click();
  const ticket = page.getByTestId("card-drawer").getByTestId("drawer-ticket");
  await expect(ticket).toContainText("ENG-77", { timeout: UI_MS });
  await expect(ticket).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-77");
  await page.getByTestId("card-drawer").getByTestId("drawer-close").click();
  await expect(page.getByTestId("card-drawer")).toBeHidden({ timeout: UI_MS });

  // A non-http link is dropped: the key shows, nothing to click.
  await card(page, "No script link").click();
  const plain = page.getByTestId("card-drawer").getByTestId("drawer-ticket");
  await expect(plain).toContainText("ATT-78", { timeout: UI_MS });
  await expect(plain).not.toHaveAttribute("href", /.*/);
});
