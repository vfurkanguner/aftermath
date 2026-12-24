// UI 15 (owner request 2026-12-12: "activity steps should be more colorful"): the card drawer's
// activity timeline and a turn's steps draw one mark per step, its kind by icon and how it went by
// colour (`apps/web/src/components/ui/step-mark.tsx`), the same colours everywhere. On the real
// built app.
//
// How this can fail (written before the code):
// - every step is still a grey icon, or two different verdicts (approved, failed) share a colour;
// - a failure folds into a burst and hides, or a burst drops lines from the page (find, e2e);
// - the colour is the only signal: no words for a screen reader, no "Owner"/"Automatic";
// - a tile's icon is too faint on its tint in some theme (UI 8: icons 3:1 on their tile), or a
//   timeline dot on the drawer (UI v2 Activity draws the drawer's steps as dots, newest first);
// - a running mark pulses under Reduce Motion;
// - a long line pushes the drawer sideways, or cannot be read in full.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { card, drawerTab, rpcCard } from "./helpers/board";
import { applyTheme, closeGallery, DS_THEMES, openGallery } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker } from "./helpers/phase10";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const tr10 = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1) ?? tr10.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
  await disposeTracker(tr10);
});
test.afterAll(() => writeReport());

const withDb = (e: P13Env, run: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    run(db);
  } finally {
    db.close();
  }
};

const LONG = `Merge check failed: npx vp run -r typecheck (exit 2)\n\n${"src/cart/totals.ts(12,4): error TS2322: Type 'string' is not assignable to type 'number'.\n".repeat(6).trim()}`;

/** The seeded lines, oldest first, with the tone each must get (minutes ago). */
const LINES: ReadonlyArray<readonly [number, string, string]> = [
  [180, "Created in To do by Claude (thread “plan the cart”)", "neutral"],
  [170, "Started by the dispatcher", "running"],
  [150, "Moved to Review by Claude", "neutral"],
  [149, "Moved to Test by Claude", "neutral"],
  [148, "Moved to Merge by Claude", "neutral"],
  [120, "Review requested changes → fix run 1/3", "warning"],
  [100, "Tests failed → fix run 2/3", "danger"],
  [90, "Harness: pnpm test — the sandbox denied the check", "warning"],
  [80, LONG, "danger"],
  [60, "Moved to Review by the owner", "accent"],
  [30, "Review approved → Test (e2e)", "success"],
  [10, "Merged as 1a2b3c4", "success"],
];

type Rgb = readonly number[];
const contrast = (a: Rgb, b: Rgb): number => {
  const lum = (c: Rgb) => {
    const [r, g, b2] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/**
 * Each step mark under `root`: its tone, its icon's colour and its tile's, as RGB (resolves
 * color-mix). With `slot: "step-dot"` (the drawer's timeline, UI v2), the dot's colour and the
 * drawer's surface it sits on.
 */
const marks = (page: Page, root: string, slot: "step-mark" | "step-dot" = "step-mark") =>
  page.evaluate(async ([sel, kind]) => {
    for (const el of document.querySelectorAll(`${sel} [data-slot="${kind}"]`)) void getComputedStyle(el).color;
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)))
        .map((a) => a.finished.catch(() => undefined)),
    );
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgb = (color: string): number[] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    };
    return [...document.querySelectorAll<HTMLElement>(`${sel} [data-slot="${kind}"]`)]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const cs = getComputedStyle(el);
        const under = kind === "step-dot" ? getComputedStyle(el.closest<HTMLElement>('[data-testid="card-drawer"]') ?? document.body) : cs;
        return { tone: el.dataset.tone ?? "", fg: rgb(cs.color), bg: rgb(under.backgroundColor) };
      });
  }, [root, slot] as const);

test("activity-timeline-in-color", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr);
  const seeded = await rpcCard(e.page, e.projectId, "colourful timeline card", { column: "backlog" });
  await closeP13(tr, e);
  withDb(e, (db) => {
    const insert = db.prepare("INSERT INTO card_activity (id, card_id, at, text, actor) VALUES (?, ?, ?, ?, NULL)");
    const now = Date.now();
    LINES.forEach(([min, text], i) => insert.run(`ui15-a${i}`, seeded.id, new Date(now - min * 60_000).toISOString(), text));
  });
  e = await relaunchP13(tr, e);
  await card(e.page, "colourful timeline card").getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  const activity = drawer.getByTestId("drawer-activity");

  // Every line is in the page, word for word, the folded ones included; newest first (UI v2).
  const newest = [...LINES].reverse();
  await expect(drawer.getByTestId("drawer-activity-line")).toHaveText(newest.map(([, text]) => text.replace(/\s+/g, " ")), { timeout: UI_MS });

  // The three moves in a row fold into one step; failures and warnings stand on their own.
  const burst = activity.getByTestId("drawer-activity-burst");
  await expect(burst).toHaveCount(1);
  await expect(burst).toHaveAttribute("data-kind", "moved");
  const toggle = burst.getByTestId("drawer-activity-burst-toggle");
  await expect(toggle).toHaveText("3 moves");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(burst.getByTestId("drawer-activity-line").first()).toBeHidden();

  // Each visible step has its tone (the burst's lines are the "moved" neutral ones).
  const tones = await activity.getByTestId("drawer-activity-step").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.tone));
  expect(tones).toEqual(newest.map(([, , tone]) => tone));

  // Never colour alone: the tone in words for a screen reader, who in words for the owner's and the steward's lines.
  const owner = activity.getByTestId("drawer-activity-step").filter({ hasText: "Moved to Review by the owner" });
  await expect(owner.locator(".sr-only")).toHaveText("By the owner:");
  await expect(owner.getByTestId("drawer-activity-actor")).toHaveText("Owner");
  const steward = activity.getByTestId("drawer-activity-step").filter({ hasText: "Started by the dispatcher" });
  await expect(steward.getByTestId("drawer-activity-actor")).toHaveText("Automatic");
  const failed = activity.getByTestId("drawer-activity-step").filter({ hasText: "Tests failed" });
  await expect(failed.locator(".sr-only")).toHaveText("Failed:");

  // Different verdicts, different colours: approved green, failed red, changes amber.
  const colourOf = (tone: string) => activity.locator(`[data-slot="step-dot"][data-tone="${tone}"]`).first().evaluate((el) => getComputedStyle(el).color);
  const seen = new Set([await colourOf("success"), await colourOf("danger"), await colourOf("warning"), await colourOf("running"), await colourOf("accent"), await colourOf("neutral")]);
  expect(seen.size, "six tones, six colours").toBe(6);

  // The long failure folds to two lines, opens in full, and never pushes the drawer sideways.
  const long = activity.getByTestId("drawer-activity-step").filter({ hasText: "Merge check failed" });
  const longLine = long.getByTestId("drawer-activity-line");
  const folded = (await longLine.boundingBox())!.height;
  await long.getByTestId("drawer-activity-more").click();
  await expect(long.getByTestId("drawer-activity-more")).toHaveText("Show less");
  expect((await longLine.boundingBox())!.height, "the full message is taller than its fold").toBeGreaterThan(folded);
  const box = (await drawer.boundingBox())!;
  for (const right of await drawer.getByTestId("drawer-activity-line").evaluateAll((els) => els.filter((el) => el.getClientRects().length > 0).map((el) => el.getBoundingClientRect().right))) {
    expect(right, "inside the drawer").toBeLessThanOrEqual(box.x + box.width + 1);
  }

  // Unfolded, the burst shows its three lines on the rail.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(burst.getByTestId("drawer-activity-line")).toHaveText(["Moved to Merge by Claude", "Moved to Test by Claude", "Moved to Review by Claude"]);
  await expect(burst.getByTestId("drawer-activity-line").first()).toBeVisible();

  // Every theme: each step's dot reads on the drawer (UI 8: 3:1 for a graphic), and a screenshot for the audit.
  const minimum: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    const read = await marks(e.page, '[data-testid="drawer-activity"]', "step-dot");
    expect(read.length, `${theme.id} dots`).toBeGreaterThanOrEqual(LINES.length);
    for (const m of read.filter((x) => x.tone !== "neutral")) expect(contrast(m.fg, m.bg), `${theme.id} ${m.tone} dot`).toBeGreaterThanOrEqual(3);
    minimum[theme.id] = Math.min(...read.filter((x) => x.tone !== "neutral").map((m) => contrast(m.fg, m.bg)));
    await activity.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await screenshot(e.page, "activity-timeline-in-color", theme.id);
  }
  evidence("activity-timeline-in-color", { tones, minDotContrast: minimum });
});

test("step-marks-every-theme-and-reduce-motion", async () => {
  const { page } = await launchTracked(tr10, homeOf(tr10));
  const gallery = await openGallery(page);
  const steps = gallery.getByTestId("ds-step-marks");
  await expect(steps).toBeVisible();
  const minimum: Record<string, number> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const read = await marks(page, '[data-testid="ds-step-marks"]');
    const tinted = read.filter((m) => m.tone !== "neutral");
    for (const m of tinted) expect(contrast(m.fg, m.bg), `${theme.id} ${m.tone} icon`).toBeGreaterThanOrEqual(3);
    // The seven tones of the first row are seven colours.
    const row = read.slice(0, 7);
    expect(new Set(row.map((m) => m.fg.join(","))).size, `${theme.id}: seven tones apart`).toBe(7);
    minimum[theme.id] = Math.min(...tinted.map((m) => contrast(m.fg, m.bg)));
    await steps.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await screenshot(page, "step-marks-every-theme-and-reduce-motion", theme.id);
  }
  // A running mark rings while motion is allowed, and stands still under Reduce Motion.
  const pulse = steps.locator('[data-slot="step-mark"][data-pulse]').first();
  const ring = () => pulse.evaluate((el) => getComputedStyle(el, "::after").animationName);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  expect(await ring()).toBe("am-step-pulse");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await ring()).toBe("none");
  await page.emulateMedia({ reducedMotion: null });
  evidence("step-marks-every-theme-and-reduce-motion", { minIconContrast: minimum });
  await closeGallery(page);
});
