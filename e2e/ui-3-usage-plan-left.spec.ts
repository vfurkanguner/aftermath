// UI 3: Usage — how much of the plan is left, per account (the "Plan left" cards and the sidebar's
// Usage chip). On the real built app with the scripted agent, whose `planUsage` stands in for
// Claude's no-turn usage check (five_hour 30 % used, seven_day 38 %, seven_day_opus 85 %, extra
// usage $12.50 of $50.00).
//  - plan-left-no-data-then-check: before any turn the account's card says why it is empty and
//    offers "Check now"; the check fills it: weekly large (62 % left, success), Opus under it (15 %
//    left, danger), the 5-hour window last (70 % left), extra usage this month; the sidebar chip
//    reads "Weekly 62% left". Meter values are the share LEFT.
//  - plan-left-every-theme: the cards in all ten themes; each meter's fill is its status token's
//    colour, and the "% left" text reads on the card (4.5:1).
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn, no real CLI.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10, UI_MS } from "./helpers/phase10";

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
  await expect(page.getByTestId("usage-plan-chip")).toHaveCount(0);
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
  await expect(weekly).toContainText("62% left");
  await expect(weekly).toHaveAttribute("data-tone", "success");
  await expect(weekly.getByRole("meter")).toHaveAttribute("aria-valuenow", "62");
  await expect(weekly).toContainText(/resets [A-Z][a-z]{2} \d{2}:\d{2}/);
  await expect(row(card, "seven_day_opus")).toContainText("15% left");
  await expect(row(card, "seven_day_opus")).toHaveAttribute("data-tone", "danger");
  const five = row(card, "five_hour");
  await expect(five).toContainText("70% left");
  await expect(five).toContainText(/resets in 2 h (9|10) m/);
  // Weekly first, Opus under it, the 5-hour window last.
  const order = await card.locator('[data-testid="usage-rate-limit"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-window")));
  expect(order).toEqual(["seven_day", "seven_day_opus", "five_hour"]);
  await expect(card.getByTestId("usage-extra")).toContainText("$12.50 of $50.00 spent this month");
  await expect(page.getByTestId("usage-plan-chip")).toHaveText("Weekly 62% left");
  await expect(page.getByTestId("usage-plan-chip")).toHaveAttribute("data-tone", "success");
  await screenshot(page, t, "checked");
  evidence(t, { order, chip: "Weekly 62% left" });
});

test("plan-left-every-theme", async () => {
  const t = "plan-left-every-theme";
  const { page } = await launchTracked(tr, homeOf(tr));
  const card = await openUsageAndCheck(page);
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
        probe.className = `bg-status-${m.dataset.tone}`;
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
