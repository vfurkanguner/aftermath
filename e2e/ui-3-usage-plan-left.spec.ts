// UI 3: Usage — how much of the plan is left, per account (the "Plan left" cards and the sidebar's
// Usage chip). On the real built app with the scripted agent, whose `planUsage` stands in for
// Claude's no-turn usage check (five_hour 30 % used, seven_day 38 %, seven_day_opus 85 %, extra
// usage $12.50 of $50.00).
//  - plan-left-no-data-then-check: before any turn the account's card says why it is empty and
//    offers "Check now"; the check fills it (Usage v2: the share USED): the 5-hour window first
//    (30 % used), weekly (38 % used, success), Opus under it (85 % used, danger), extra usage this
//    month; the sidebar chip still reads the share left, "Weekly 62% left".
//  - plan-left-every-theme: the cards in all ten themes; each meter's fill is the text colour, or
//    its status token's when warning or danger, and the "% used" text reads on the card (4.5:1); the sidebar chip and its tooltip
//    read too, and the chip's fill is its status token's.
//  - plan-chip-follows-selected-account (owner request 2026-12-11): the chip shows the account
//    picked last in the composer, never another's: a new account without data reads "—" with a
//    tooltip saying why, its Check now fills it (its own numbers, set by the scripted agent's
//    per-account override), the Usage panel marks it "Current", the choice survives a restart,
//    and picking the first account again brings its numbers back. The tooltip names the account
//    and lists each window with its share left and reset.
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn, no real CLI.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10, relaunchP10, setupP10, UI_MS } from "./helpers/phase10";
import { createAccount, DEFAULT_ACCOUNT_NAME } from "./helpers/phase9";
// The scripted agent's per-account plan windows: used % per window, in this file of a config dir.
import { PLAN_USAGE_OVERRIDE_FILE } from "../packages/agent-scripted/src/plan-usage-override";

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

const chipOf = (page: Page): Locator => page.getByTestId("usage-plan-chip");

/** Hovers the chip; its tooltip (Radix also renders a hidden copy for screen readers: the first). */
async function chipTooltip(page: Page): Promise<Locator> {
  await page.mouse.move(0, 0);
  await chipOf(page).hover();
  const tip = page.locator('[data-slot="tooltip-content"]').getByTestId("usage-plan-chip-tooltip");
  await expect(tip).toBeVisible({ timeout: UI_MS });
  return tip;
}

/** Picks `name` in a new draft's composer account picker. */
async function pickInComposer(page: Page, name: string | RegExp): Promise<void> {
  await page.getByTestId("new-chat").first().click();
  const picker = page.locator('[data-panel-kind="draft"]').getByTestId("account-picker").first();
  await expect(picker).toBeVisible({ timeout: UI_MS });
  await picker.click();
  await page.getByRole("option").filter({ hasText: name }).click();
}

async function openUsageAndCheck(page: Page): Promise<Locator> {
  await page.getByTestId("open-usage").click();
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
  // The selected account has no data yet: "—", and the tooltip says whose and why.
  await expect(chipOf(page)).toHaveText("—", { timeout: UI_MS });
  await expect(chipOf(page)).toHaveAttribute("data-has-data", "false");
  await expect(chipOf(page)).toHaveAttribute("data-tone", "neutral");
  const emptyTip = await chipTooltip(page);
  await expect(emptyTip.getByTestId("usage-plan-chip-account")).toHaveText(DEFAULT_ACCOUNT_NAME);
  await expect(emptyTip.getByTestId("usage-plan-chip-reason")).toContainText("No plan limits yet");
  await expect(emptyTip.getByTestId("usage-plan-chip-reason")).toContainText("Appears after the first Claude turn on this account.");
  await screenshot(page, t, "chip-no-data");
  await page.mouse.move(0, 0);
  await page.getByTestId("open-usage").click();
  const empty = page.getByTestId("usage-plan-empty").first();
  await expect(empty).toBeVisible({ timeout: UI_MS });
  await expect(empty).toContainText("No plan limits yet");
  await expect(empty).toContainText("Appears after the first Claude turn on this account.");
  await expect(empty.getByRole("button", { name: "Check now" })).toBeVisible();
  await screenshot(page, t, "no-data");

  const card = await openUsageAndCheck(page);
  const weekly = row(card, "seven_day");
  await expect(weekly).toContainText("Weekly");
  await expect(weekly).toContainText("38% used");
  await expect(weekly).toHaveAttribute("data-tone", "success");
  await expect(weekly.getByRole("meter")).toHaveAttribute("aria-valuenow", "38");
  await expect(weekly).toContainText(/resets [A-Z][a-z]{2} \d{2}:\d{2}/);
  await expect(row(card, "seven_day_opus")).toContainText("85% used");
  await expect(row(card, "seven_day_opus")).toHaveAttribute("data-tone", "danger");
  const five = row(card, "five_hour");
  await expect(five).toContainText("30% used");
  await expect(five).toContainText(/resets in 2 h (9|10) m/);
  // Usage v2: the 5-hour window first, then weekly, Opus under it.
  const order = await card.locator('[data-testid="usage-rate-limit"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-window")));
  expect(order).toEqual(["five_hour", "seven_day", "seven_day_opus"]);
  await expect(card.getByTestId("usage-extra")).toContainText("$12.50 of $50.00 spent this month");
  // Opus has 15 % left, under 20 %: the chip shows that, the most constraining window, not weekly.
  await expect(chipOf(page)).toHaveText("Weekly · Opus 15% left");
  await expect(chipOf(page)).toHaveAttribute("data-window", "seven_day_opus");
  await expect(chipOf(page)).toHaveAttribute("data-tone", "danger");
  await expect(card.getByTestId("usage-current-badge")).toHaveText("Current");
  await screenshot(page, t, "checked");
  evidence(t, { order, chip: "Weekly · Opus 15% left" });
});

test("plan-left-every-theme", async () => {
  const t = "plan-left-every-theme";
  const { page } = await launchTracked(tr, homeOf(tr));
  const card = await openUsageAndCheck(page);
  const minContrast: Record<string, number> = {};
  const tooltipContrast: Record<string, number> = {};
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
      // The label and the "% used" amount (the muted reset line is the theme's own muted text).
      const texts = [...root.querySelectorAll<HTMLElement>('[data-testid="usage-rate-limit"] > div:first-child > span')].map((s) =>
        ratio(rgb(getComputedStyle(s).color), surface),
      );
      return { fills, minText: Math.min(...texts) };
    });
    for (const f of result.fills) expect(f.matches, `${theme.id} ${f.tone} meter`).toBe(true);
    expect(result.minText, `${theme.id} text`).toBeGreaterThanOrEqual(4.5);
    minContrast[theme.id] = Math.round(result.minText * 100) / 100;
    await screenshot(page, t, theme.id);

    // The sidebar chip (its status token's fill and text) and its tooltip read in this theme.
    const tip = await chipTooltip(page);
    const chip = await chipOf(page).evaluate((el) => {
      const probe = document.createElement("span");
      probe.className = `bg-status-${el.dataset.tone}-bg text-status-${el.dataset.tone}`;
      document.body.append(probe);
      const want = getComputedStyle(probe);
      const got = getComputedStyle(el);
      const matches = got.backgroundColor === want.backgroundColor && got.color === want.color;
      probe.remove();
      return { tone: el.dataset.tone, matches };
    });
    expect(chip.matches, `${theme.id} chip ${chip.tone} token`).toBe(true);
    const ratios = await tip.evaluate((root) => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      const rgb = (color: string, under?: string): number[] => {
        ctx.clearRect(0, 0, 1, 1);
        if (under !== undefined) {
          ctx.fillStyle = under;
          ctx.fillRect(0, 0, 1, 1);
        }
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
      const bubble = root.closest<HTMLElement>('[data-slot="tooltip-content"]')!;
      const bgColor = getComputedStyle(bubble).backgroundColor;
      const bg = rgb(bgColor);
      // Each text node's colour, its opacity folded in over the bubble.
      return [...root.querySelectorAll<HTMLElement>("span")]
        .filter((s) => s.children.length === 0 && s.textContent !== "")
        .map((s) => {
          const style = getComputedStyle(s);
          let opacity = 1;
          for (let el: HTMLElement | null = s; el !== null && el !== bubble; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity);
          ctx.globalAlpha = opacity;
          const fg = rgb(style.color, bgColor);
          ctx.globalAlpha = 1;
          return ratio(fg, bg);
        });
    });
    expect(Math.min(...ratios), `${theme.id} chip tooltip text`).toBeGreaterThanOrEqual(4.5);
    tooltipContrast[theme.id] = Math.round(Math.min(...ratios) * 100) / 100;
    await screenshot(page, t, `${theme.id}-chip-tooltip`);
    await page.mouse.move(0, 0);
  }
  evidence(t, { minContrast, tooltipContrast });
});

test("plan-chip-follows-selected-account", async () => {
  const t = "plan-chip-follows-selected-account";
  // A project, so "New chat" opens a draft with its composer.
  let env = await setupP10(tr);
  let page = env.page;
  // The first account has data (the default scripted windows).
  const first = await openUsageAndCheck(page);
  const firstId = (await first.getAttribute("data-testid"))!.replace("rate-limits-account-", "");
  await expect(chipOf(page)).toHaveAttribute("data-account-id", firstId);
  await expect(chipOf(page)).toHaveText("Weekly · Opus 15% left");

  // A second account, its own windows (weekly 90 % left, 5-hour 95 %), not checked yet.
  const b = await createAccount(page, "B", { shareSetup: false });
  writeFileSync(join(b.configDir!, PLAN_USAGE_OVERRIDE_FILE), JSON.stringify({ seven_day: 10, five_hour: 5 }));

  // Picking B in the composer: the chip follows at once, and never shows the first account's numbers.
  await pickInComposer(page, /^B$/);
  await expect(chipOf(page)).toHaveAttribute("data-account-id", b.id, { timeout: UI_MS });
  await expect(chipOf(page)).toHaveText("—");
  const emptyTip = await chipTooltip(page);
  await expect(emptyTip.getByTestId("usage-plan-chip-account")).toHaveText("B");
  await expect(emptyTip.getByTestId("usage-plan-chip-reason")).toContainText("No plan limits yet");
  await expect(emptyTip.getByTestId("usage-plan-chip-window")).toHaveCount(0);
  await screenshot(page, t, "picked-b-no-data");
  await page.mouse.move(0, 0);

  // The Usage panel keeps every account and marks B "Current"; B's Check now fills the chip live.
  await page.getByTestId("open-usage").click();
  const bCard = page.getByTestId(`rate-limits-account-${b.id}`);
  await expect(bCard).toHaveAttribute("data-current", "true", { timeout: UI_MS });
  await expect(bCard.getByTestId("usage-current-badge")).toHaveText("Current");
  await expect(page.getByTestId(`rate-limits-account-${firstId}`)).toHaveAttribute("data-current", "false");
  await expect(page.getByTestId(`rate-limits-account-${firstId}`).getByTestId("usage-current-badge")).toHaveCount(0);
  await bCard.getByTestId(`usage-check-now-${b.id}`).click();
  await expect(bCard).toHaveAttribute("data-has-data", "true", { timeout: UI_MS });
  await expect(chipOf(page)).toHaveText("Weekly 90% left", { timeout: UI_MS });
  await expect(chipOf(page)).toHaveAttribute("data-tone", "success");
  await screenshot(page, t, "b-checked");

  // The tooltip: B's name, then each window with its share left and its reset.
  const tip = await chipTooltip(page);
  await expect(tip.getByTestId("usage-plan-chip-account")).toHaveText("B");
  const windows = tip.getByTestId("usage-plan-chip-window");
  await expect(windows).toHaveCount(2);
  await expect(windows.nth(0)).toHaveAttribute("data-window", "seven_day");
  await expect(windows.nth(0)).toContainText("Weekly");
  await expect(windows.nth(0)).toContainText("90% left");
  await expect(windows.nth(0)).toContainText(/resets [A-Z][a-z]{2} \d{2}:\d{2}/);
  await expect(windows.nth(1)).toHaveAttribute("data-window", "five_hour");
  await expect(windows.nth(1)).toContainText("5-hour");
  await expect(windows.nth(1)).toContainText("95% left");
  await expect(windows.nth(1)).toContainText(/resets in 2 h (9|10) m/);
  const tipText = await tip.innerText();
  await screenshot(page, t, "tooltip");
  await page.mouse.move(0, 0);

  // A restart keeps the selection (and the stored limits): the chip still reads B.
  env = await relaunchP10(tr, env);
  page = env.page;
  await expect(chipOf(page)).toHaveAttribute("data-account-id", b.id, { timeout: UI_MS });
  await expect(chipOf(page)).toHaveText("Weekly 90% left");
  await screenshot(page, t, "after-restart");

  // Picking the first account again brings its numbers back.
  await pickInComposer(page, DEFAULT_ACCOUNT_NAME);
  await expect(chipOf(page)).toHaveAttribute("data-account-id", firstId, { timeout: UI_MS });
  await expect(chipOf(page)).toHaveText("Weekly · Opus 15% left");
  await screenshot(page, t, "picked-first-again");
  evidence(t, { firstId, b: b.id, emptyChip: "—", bChip: "Weekly 90% left", tooltip: tipText, persistedAcrossRestart: true });
});
