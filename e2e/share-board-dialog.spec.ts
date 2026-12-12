// Goal 5 "Sharing and organizations", card 1: the Share board dialog, opened from the board's `…`
// menu. Step 1 "Where it lives" (Personal, or a new organization by name; what moves to the cloud
// and what stays on each machine), step 2 "Who works on it" (invites with roles, "Everyone in <org>
// can join", what agents may pick up, who approves merges). Sharing itself is not available yet,
// so the last button stays off and says so. On the real built app, in every theme.
//
// How this can fail (written before the code):
// - "Share board…" is missing from the `…` menu, or opens nothing;
// - Continue lets a new organization through without a name;
// - pasted addresses are not split, a wrong one is dropped silently, or a repeat is added twice;
// - "Everyone in <org> can join" shows for Personal, or not for an organization;
// - Back loses step 1's choice; the dialog reopens on step 2 or with the old invites;
// - a theme leaves a part of the dialog unreadable (the screenshots per theme).
import { expect, test } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { disposeP13, newP13Tracker, p13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const TITLE = "share-board-dialog-where-and-who";

test(TITLE, async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  const page = e.page;
  const dialog = page.getByTestId("share-board-dialog");

  await page.getByTestId("board-menu").click();
  await page.getByTestId("board-share-open").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });

  // Step 1: Personal is picked (no organization yet); what moves and what stays.
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1);
  await expect(dialog.getByTestId("share-where-personal")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("share-moves")).toContainText("Cards");
  await expect(dialog.getByTestId("share-stays")).toContainText("Chats");
  await expect(dialog.getByTestId("share-stays")).toContainText("keys");
  await screenshot(page, TITLE, "where");

  // A new organization needs a name.
  await dialog.getByTestId("share-where-new").click();
  await expect(dialog.getByTestId("share-new-org-name")).toBeFocused({ timeout: UI_MS });
  await dialog.getByTestId("share-next").click();
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1);
  await expect(dialog).toContainText("Name the organization.");
  await dialog.getByTestId("share-new-org-name").fill("Initech");
  await dialog.getByTestId("share-next").click();

  // Step 2: invites, split and checked; the organization's join switch; agents and merges.
  await expect(dialog.locator('[data-step="who"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(dialog.getByTestId("share-open-to-org")).toBeVisible();
  await expect(dialog).toContainText("Everyone in Initech can join");
  await dialog.getByTestId("share-invite-input").fill("Ada@initech.com, bob@initech.com; nope");
  await dialog.getByTestId("share-invite-add").click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(2);
  await expect(dialog.getByTestId("share-invite-note")).toContainText("nope");
  await expect(dialog.getByTestId("share-invite-input")).toHaveValue("nope");
  await dialog.getByTestId("share-invite-input").fill("ada@initech.com");
  await dialog.getByTestId("share-invite-add").click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(2);
  await dialog.getByTestId("share-invitee-remove").last().click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(1);
  await expect(dialog.getByTestId("share-invitee").first()).toHaveAttribute("data-email", "ada@initech.com");
  await expect(dialog.getByTestId("share-agent-pickup")).toBeVisible();
  await expect(dialog.getByTestId("share-merge-approvers")).toBeVisible();
  await expect(dialog.getByTestId("share-unavailable")).toBeVisible();
  await expect(dialog.getByTestId("share-submit")).toBeDisabled();
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await screenshot(page, TITLE, `who-${theme.id}`);
  }
  await applyTheme(page, DS_THEMES[0]);

  // Back keeps step 1's choice; Personal has no join switch.
  await dialog.getByTestId("share-back").click();
  await expect(dialog.getByTestId("share-new-org-name")).toHaveValue("Initech");
  await dialog.getByTestId("share-where-personal").click();
  await dialog.getByTestId("share-next").click();
  await expect(dialog.getByTestId("share-open-to-org")).toHaveCount(0);

  // Closing and reopening starts over.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await page.getByTestId("board-menu").click();
  await page.getByTestId("board-share-open").click();
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1, { timeout: UI_MS });
  await dialog.getByTestId("share-next").click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(0);
});
