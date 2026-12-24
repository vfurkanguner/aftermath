// UI 3: Usage — how much of the plan is left, per account (the "Plan left" cards and the status
// bar's usage chip; the sidebar's 5-hour bar left with UI v3: not in the design).
// On the real built app with the scripted agent, whose `planUsage` stands in for
// Claude's no-turn usage check (five_hour 30 % used, seven_day 38 %, seven_day_opus 85 %, extra
// usage $12.50 of $50.00).
//  - plan-left-no-data-then-check: before any turn the account's card says why it is empty and
//    offers "Check now"; the check fills it (Usage v2: the share USED): the 5-hour window first
//    (70 % left), weekly (62 % left, success), Opus under it (15 % left, danger), extra usage this
//    month; the status bar's usage chip reads "70%".
//  - plan-left-every-theme: the cards in all themes; each meter's fill is the text colour, or its
//    status token's when warning or danger, and the "% left" text reads on the card (4.5:1).
//  - plan-chip-follows-selected-account (owner request 2026-12-11): the sidebar's account and
//    the usage chip show the account picked last in the composer, never another's: a new account
//    without data reads "—", its Check now fills it (its own numbers, set by the scripted agent's
//    per-account override), the Usage panel marks it "Current", the choice survives a restart,
//    and picking the first account again brings its numbers back.
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn, no real CLI.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { applyTheme, DS_THEMES, expectCssInEveryTheme } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10, relaunchP10, setupP10, UI_MS } from "./helpers/phase10";
import { createAccount, DEFAULT_ACCOUNT_NAME } from "./helpers/phase9";
// The scripted agent's per-account plan windows: used % per window, in this file of a config dir.
import { PLAN_USAGE_OVERRIDE_FILE } from "../packages/agent-scripted/src/plan-usage-override";
import { openUsageFromStatusBar } from "./helpers/dock";

const { evidence, record, writeReport, screenshot } = p10;
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const row = (scope: Page | Locator, window: string): Locator =>
  scope.locator(`[data-testid="usage-rate-limit"][data-window="${window}"]`);

/** The status bar usage chip's 5-hour figure for the selected Claude account ("70%", "—" before any reading). */
const fiveHourOf = (page: Page): Locator => page.getByTestId("usage-five-hour-text");
const accountNameOf = (page: Page): Locator => page.getByTestId("sidebar-account-name");

/** Picks `name` in a new draft's composer account picker. */
async function pickInComposer(page: Page, name: string | RegExp): Promise<void> {
  await page.getByTestId("new-chat").first().click();
  const picker = page.locator('[data-panel-kind="draft"]').getByTestId("account-picker").first();
  await expect(picker).toBeVisible({ timeout: UI_MS });
  await picker.click();
  await page.getByRole("option").filter({ hasText: name }).click();
}

async function openUsageAndCheck(page: Page): Promise<Locator> {
  await openUsageFromStatusBar(page);
  await expect(page.locator('[data-testid="usage-panel"][data-state="ready"]')).toBeVisible({ timeout: UI_MS });
  const card = page.locator('[data-testid^="rate-limits-account-"]').first();
  await expect(card).toHaveAttribute("data-has-data", "false", { timeout: UI_MS });
  await card.locator('[data-testid^="usage-check-now-"]').click();
  await expect(card).toHaveAttribute("data-has-data", "true", { timeout: UI_MS });
  return card;
}

test("plan-left-no-data-then-check", async () => {
  const t = "plan-left-no-data-then-check";
  const { page } = await launchTracked(tr, homeOf(tr));
  // The selected account has no data yet: the usage chip reads "—".
  await expect(fiveHourOf(page)).toHaveText("—", { timeout: UI_MS });
  await expect(accountNameOf(page)).toHaveText(DEFAULT_ACCOUNT_NAME);
  await screenshot(page, t, "bar-no-data");
  await openUsageFromStatusBar(page);
  const empty = page.getByTestId("usage-plan-empty").first();
  await expect(empty).toBeVisible({ timeout: UI_MS });
  await expect(empty).toContainText("No limits yet. They appear after the first turn.");
  await expect(empty.getByRole("button", { name: "Check now" })).toBeVisible();
  await screenshot(page, t, "no-data");

  const card = await openUsageAndCheck(page);
  const weekly = row(card, "seven_day");
  await expect(weekly).toContainText("Weekly");
  await expect(weekly).toContainText("62% left");
  await expect(weekly).toHaveAttribute("data-tone", "success");
  await expect(weekly.getByRole("meter")).toHaveAttribute("aria-valuenow", "62");
  await expect(weekly).toContainText(/Resets [A-Z][a-z]+day \d{2}:\d{2}|Runs out .+ · resets [A-Z][a-z]{2}/);
  await expect(row(card, "seven_day_opus")).toContainText("15% left");
  await expect(row(card, "seven_day_opus")).toHaveAttribute("data-tone", "danger");
  const five = row(card, "five_hour");
  await expect(five).toContainText("70% left");
  await expect(five).toContainText(/Resets in 2 h (9|10) m/);
  // Usage v2: the 5-hour window first, then weekly, Opus under it.
  const order = await card.locator('[data-testid="usage-rate-limit"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-window")));
  expect(order).toEqual(["five_hour", "seven_day", "seven_day_opus"]);
  await expect(card.getByTestId("usage-extra")).toContainText("25% used");
  await expect(card.getByTestId("usage-extra")).toContainText("$12.50 of $50 this month");
  // The usage chip: 70 % of the window left.
  await expect(fiveHourOf(page)).toHaveText("70%");
  await expect(card.getByTestId("usage-current-badge")).toHaveText("In use");
  await screenshot(page, t, "checked");
  evidence(t, { order, fiveHour: "70%" });
});

test("plan-left-every-theme", async () => {
  const t = "plan-left-every-theme";
  const { page } = await launchTracked(tr, homeOf(tr));
  const card = await openUsageAndCheck(page);
  // UI v3 (UsageSlack): the cards have 14 px corners, in every theme.
  await expectCssInEveryTheme(page, [
    [card, "border-top-left-radius", "14px"],
    [page.getByTestId("usage-chart"), "border-top-left-radius", "14px"],
  ]);
  const minContrast: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const result = await card.evaluate((root) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      const rgb = (color: string): number[] => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      };
      const lum = (c: number[]) => {
        const [r, g, b] = c.map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ratio = (a: number[], b: number[]) => {
        const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
        return (hi! + 0.05) / (lo! + 0.05);
      };
      const surface = rgb(getComputedStyle(root).backgroundColor);
      const fills = [...root.querySelectorAll<HTMLElement>('[role="meter"]')].map((m) => {
        const probe = document.createElement("div");
        // Usage v2: the line is the text colour; warning and danger take their status token.
        const tone = m.dataset.tone;
        probe.className = tone === "warning" || tone === "danger" ? `bg-status-${tone}` : "bg-text";
        document.body.append(probe);
        const want = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { tone: m.dataset.tone, matches: getComputedStyle(m.firstElementChild as HTMLElement).backgroundColor === want };
      });
      // The label and the "% left" amount (the muted reset line is the theme's own muted text).
      const texts = [...root.querySelectorAll<HTMLElement>('[data-testid="usage-rate-limit"] > div:first-child > span')].map((s) =>
        ratio(rgb(getComputedStyle(s).color), surface),
      );
      return { fills, minText: Math.min(...texts) };
    });
    for (const f of result.fills) expect(f.matches, `${theme.id} ${f.tone} meter`).toBe(true);
    expect(result.minText, `${theme.id} text`).toBeGreaterThanOrEqual(4.5);
    minContrast[theme.id] = Math.round(result.minText * 100) / 100;
    await screenshot(page, t, theme.id);

  }
  evidence(t, { minContrast });
});

test("plan-chip-follows-selected-account", async () => {
  const t = "plan-chip-follows-selected-account";
  // A project, so "New chat" opens a draft with its composer.
  let env = await setupP10(tr);
  let page = env.page;
  // The first account has data (the default scripted windows).
  const first = await openUsageAndCheck(page);
  const firstId = (await first.getAttribute("data-testid"))!.replace("rate-limits-account-", "");
  await expect(accountNameOf(page)).toHaveText(DEFAULT_ACCOUNT_NAME);
  await expect(fiveHourOf(page)).toHaveText("70%");

  // A second account, its own windows (weekly 90 % left, 5-hour 95 %), not checked yet.
  const b = await createAccount(page, "B", { shareSetup: false });
  writeFileSync(join(b.configDir!, PLAN_USAGE_OVERRIDE_FILE), JSON.stringify({ seven_day: 10, five_hour: 5 }));

  // Picking B in the composer: the sidebar's account and the usage chip follow at once, and never shows the first account's numbers.
  await pickInComposer(page, /^B$/);
  await expect(accountNameOf(page)).toHaveText("B", { timeout: UI_MS });
  await expect(fiveHourOf(page)).toHaveText("—");
  await screenshot(page, t, "picked-b-no-data");

  // The Usage panel keeps every account and marks B "In use"; B's Check now fills the chip live.
  await openUsageFromStatusBar(page);
  const bCard = page.getByTestId(`rate-limits-account-${b.id}`);
  await expect(bCard).toHaveAttribute("data-current", "true", { timeout: UI_MS });
  await expect(bCard.getByTestId("usage-current-badge")).toHaveText("In use");
  await expect(page.getByTestId(`rate-limits-account-${firstId}`)).toHaveAttribute("data-current", "false");
  await expect(page.getByTestId(`rate-limits-account-${firstId}`).getByTestId("usage-current-badge")).toHaveCount(0);
  await bCard.getByTestId(`usage-check-now-${b.id}`).click();
  await expect(bCard).toHaveAttribute("data-has-data", "true", { timeout: UI_MS });
  await expect(fiveHourOf(page)).toHaveText("95%", { timeout: UI_MS });
  await screenshot(page, t, "b-checked");

  // A restart keeps the selection (and the stored limits): the sidebar still reads B.
  env = await relaunchP10(tr, env);
  page = env.page;
  await expect(accountNameOf(page)).toHaveText("B", { timeout: UI_MS });
  await expect(fiveHourOf(page)).toHaveText("95%");
  await screenshot(page, t, "after-restart");

  // Use on the other row switches to it, as its own row says at once; then back to B.
  await openUsageFromStatusBar(page);
  await page.getByTestId(`usage-use-${firstId}`).click();
  await expect(page.getByTestId(`rate-limits-account-${firstId}`)).toHaveAttribute("data-current", "true", { timeout: UI_MS });
  await expect(accountNameOf(page)).toHaveText(DEFAULT_ACCOUNT_NAME, { timeout: UI_MS });
  await page.getByTestId(`usage-use-${b.id}`).click();
  await expect(accountNameOf(page)).toHaveText("B", { timeout: UI_MS });

  // Picking the first account again brings its numbers back.
  await pickInComposer(page, DEFAULT_ACCOUNT_NAME);
  await expect(accountNameOf(page)).toHaveText(DEFAULT_ACCOUNT_NAME, { timeout: UI_MS });
  await expect(fiveHourOf(page)).toHaveText("70%");
  await screenshot(page, t, "picked-first-again");
  evidence(t, { firstId, b: b.id, empty: "—", bFiveHour: "95%", persistedAcrossRestart: true });
});
