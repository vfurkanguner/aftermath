// Goal 5 "Sharing and organizations", card 1: the Share board dialog,
// opened from the board's `…` menu. Step 1 "Share this project": where it
// lives (Personal, or a new organization by name) and what moves to the cloud and what stays on
// this Mac. Step 2 "Who works on it" (organizations only): invites with roles, "Everyone in <org>
// can join", which cards agents pick up, who approves merges. This app is signed out, so the last
// button asks to sign in (sharing itself: `share-board-org.spec.ts`). On the real built app, in
// every theme.
//
// How this can fail (written before the code):
// - "Share board…" is missing from the `…` menu, or opens nothing;
// - Personal offers a second step (it is only you), or Continue lets a nameless organization through;
// - pasted addresses are not split, a wrong one is dropped silently, or a repeat is added twice;
// - the segmented choices do not switch;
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

  // The toolbar's Share (the board's `…` menu is gone, 2026-12-19).
  await page.getByTestId("board-share").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });

  // Step 1: Personal is picked (signed out: no organization), it is only you: one step; the last
  // button asks to sign in.
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1);
  await expect(dialog).toContainText("Share this project");
  await expect(dialog.getByTestId("share-where-personal")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("share-moves")).toContainText("Board, cards and goals");
  await expect(dialog.getByTestId("share-stays")).toContainText("Threads, until you share one");
  await expect(dialog.getByTestId("share-stays")).toContainText("Your accounts and keys");
  await expect(dialog.getByTestId("share-next")).toHaveCount(0);
  await expect(dialog.getByTestId("share-submit")).toHaveCount(0);
  await expect(dialog.getByTestId("share-sign-in")).toBeEnabled();
  await expect(dialog.getByTestId("share-sign-in-note")).toBeVisible();
  await expect(dialog).not.toContainText("aren't available");
  await screenshot(page, TITLE, "where");

  // A new organization needs a name, then has a second step.
  await dialog.getByTestId("share-create-org").click();
  await expect(dialog.getByTestId("share-where-new")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("share-new-org-name")).toBeFocused({ timeout: UI_MS });
  await expect(dialog.getByTestId("share-step")).toHaveText("Step 1 of 2");
  await dialog.getByTestId("share-next").click();
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1);
  await expect(dialog).toContainText("Name the organization.");
  await dialog.getByTestId("share-new-org-name").fill("Initech");
  await expect(dialog.getByTestId("share-moves")).toContainText("Moves to Initech");
  await dialog.getByTestId("share-next").click();

  // Step 2: invites, split and checked; the organization's join switch; agents and merges.
  await expect(dialog.locator('[data-step="who"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(dialog.getByTestId("share-step")).toHaveText("Step 2 of 2");
  await expect(dialog).toContainText("Everyone in Initech can join");
  await expect(dialog.getByTestId("share-open-to-org")).toBeVisible();
  await dialog.getByTestId("share-invite-input").fill("Ada@initech.com, bob@initech.com; nope");
  await dialog.getByTestId("share-invite-add").click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(2);
  await expect(dialog.getByTestId("share-invite-note")).toContainText("nope");
  await expect(dialog.getByTestId("share-invite-input")).toHaveValue("nope");
  await dialog.getByTestId("share-invite-input").fill("ada@initech.com");
  await dialog.getByTestId("share-invite-input").press("Enter");
  await expect(dialog.getByTestId("share-invite-chip")).toHaveCount(1);
  await dialog.getByTestId("share-invite-add").click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(2);
  await dialog.getByTestId("share-invitee-remove").last().click();
  await expect(dialog.getByTestId("share-invitee")).toHaveCount(1);
  await expect(dialog.getByTestId("share-invitee").first()).toHaveAttribute("data-email", "ada@initech.com");
  await expect(dialog.getByTestId("share-agent-pickup")).toHaveAttribute("data-value", "assigned");
  await dialog.getByTestId("share-agent-pickup-any").click();
  await expect(dialog.getByTestId("share-agent-pickup")).toHaveAttribute("data-value", "any");
  await dialog.getByTestId("share-merge-approvers-anyone").click();
  await expect(dialog.getByTestId("share-merge-approvers")).toHaveAttribute("data-value", "anyone");
  await expect(dialog.getByTestId("share-sign-in-note")).toBeVisible();
  await expect(dialog.getByTestId("share-sign-in")).toHaveText("Sign in");
  // UI v2 sizes (ShareBoardDialog.dc.html; UI v3: 16 px modal radius), measured in every theme: a 16 px
  // sheet 560 px wide, a 16 px title, 34 px invite field / role picker / Invite button, 28 px
  // people avatars, footer buttons r 8 with 14 / 16 px padding.
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const m = await page.evaluate(() => {
      const box = (sel: string) => {
        const el = document.querySelector(sel);
        if (el === null) return null;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), radius: cs.borderTopLeftRadius, font: cs.fontSize, pl: cs.paddingLeft };
      };
      const d = '[data-testid="share-board-dialog"]';
      return {
        sheet: box(d),
        title: box(`${d} [data-slot="dialog-title"]`),
        field: box(`${d} label:has([data-testid="share-invite-input"])`),
        role: box('[data-testid="share-invite-role"]'),
        invite: box('[data-testid="share-invite-add"]'),
        avatar: box('[data-testid="share-invitee"] [data-slot="avatar"]'),
        back: box('[data-testid="share-back"]'),
        submit: box('[data-testid="share-sign-in"]'),
      };
    });
    const at = theme.id;
    expect([m.sheet?.radius, m.sheet?.w], `${at}: a 16 px sheet (UI v3 modals), 560 px wide`).toEqual(["16px", 560]);
    expect(m.title?.font, `${at}: a 16 px title`).toBe("16px");
    expect([m.field?.h, m.role?.h, m.invite?.h], `${at}: 34 px invite row`).toEqual([34, 34, 34]);
    expect([m.avatar?.w, m.avatar?.h], `${at}: 28 px avatars`).toEqual([28, 28]);
    expect([m.back?.radius, m.back?.pl, m.submit?.radius, m.submit?.pl], `${at}: footer buttons`).toEqual(["8px", "14px", "8px", "16px"]);
    await screenshot(page, TITLE, `who-${theme.id}`);
  }
  await applyTheme(page, DS_THEMES[0]);

  // Back keeps step 1's choice.
  await dialog.getByTestId("share-back").click();
  await expect(dialog.getByTestId("share-new-org-name")).toHaveValue("Initech");

  // Closing and reopening starts over.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  // The toolbar's Share (the board's `…` menu is gone, 2026-12-19).
  await page.getByTestId("board-share").click();
  await expect(dialog.locator('[data-step="where"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(dialog.getByTestId("share-where-personal")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("share-new-org-name")).toHaveCount(0);
});
