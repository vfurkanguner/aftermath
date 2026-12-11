// UI 8: the desktop launch screen (apps/web/src/launch/, written into index.html by the build), on
// the real built app in a diagnostics run.
//  - launch-screen-boot: the window opens on the launch screen (the theme's background and the
//    animated loading mark, nothing else) before the app is ready; once it is, the screen fades
//    and leaves the DOM at once (a ready app is not held back).
//  - launch-screen-saved-theme: a light theme saved by the last run is on <html> and the window's
//    own background from the first frame the launch screen is in (no dark flash).
//  - launch-screen-motion: the mark runs the loading mark's own animation (`am-mark-*`, 2.4 s, the
//    same as `AftermathMark animated`); under Reduce Motion nothing moves (the mark shows whole).
//  - launch-screen-every-theme: in all ten themes the screen is the theme's background and the
//    mark, in the muted foreground, reads on it; one PNG per theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn.
import { expect, test, type Page } from "@playwright/test";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, disposeTracker, homeOf, launchP10, launchTracked, newTracker, p10, setReducedMotion, type P10Env } from "./helpers/phase10";
import { connected } from "./helpers/phase9";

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

const LAUNCH = '[data-testid="launch-screen"]';
/** The shared glyph's parts: ring, horizon, two reflection lines, sun (`aftermath-mark-glyph.ts`). */
const MARK_PARTS = 5;
/** The fade (200 ms) and the removal's fallback (400 ms), with slack for a loaded runner. */
const FADE_SLACK_MS = 1_000;
/** The loading mark's keyframes and cycle (styles.css, `am-mark-animated`). */
const LOADING_ANIMATIONS = ["am-mark-ref", "am-mark-ref", "am-mark-ring", "am-mark-sun"];
const LOADING_CYCLE_MS = 2_400;

type LaunchRecord = { shown: boolean; markParts: number; animated: boolean; theme: string | null; readyAt: number | null; goneAt: number | null };
const launchRecord = (page: Page): Promise<LaunchRecord> =>
  page.evaluate(() => (window as unknown as { __aftermathLaunchRecord: LaunchRecord }).__aftermathLaunchRecord);

const openLaunch = (page: Page, open: boolean): Promise<void> =>
  page.evaluate((o) => (window as unknown as { __aftermathLaunchScreen: (open: boolean) => void }).__aftermathLaunchScreen(o), open);

/** The launch screen as painted: its background, the body's (the theme's --bg), the mark. */
const launchLook = (page: Page) =>
  page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel)!;
    const svg = el.querySelector("svg")!;
    const box = svg.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.style.color = "var(--text-muted)";
    document.body.append(probe);
    const muted = getComputedStyle(probe).color;
    probe.remove();
    const r = el.getBoundingClientRect();
    return {
      background: getComputedStyle(el).backgroundColor,
      themeBackground: getComputedStyle(document.body).backgroundColor,
      markColour: getComputedStyle(svg).color,
      muted,
      parts: svg.querySelectorAll("path").length,
      animatedClass: svg.classList.contains("am-mark-animated"),
      text: el.textContent?.trim() ?? "",
      width: Math.round(box.width),
      centre: {
        dx: Math.round(box.left + box.width / 2 - window.innerWidth / 2),
        dy: Math.round(box.top + box.height / 2 - window.innerHeight / 2),
      },
      covers: r.width === window.innerWidth && r.height === window.innerHeight,
      theme: document.documentElement.dataset.theme ?? null,
    };
  }, LAUNCH);

test("launch-screen-boot", async () => {
  const t = "launch-screen-boot";
  const launched = await launchP10(homeOf(tr));
  tr.apps.push(launched);
  const { page } = launched;
  // The first HTML carries it: it is in the DOM as soon as the page is, with the animated mark.
  // (Seen live when the runner attaches in time; the record, taken as it left, is the proof.)
  const seenLive = await page
    .waitForSelector(`${LAUNCH} svg.am-mark-animated path`, { state: "attached", timeout: 5_000 })
    .then(() => true, () => false);
  await connected(page);
  await expect(page.locator(LAUNCH)).toHaveCount(0, { timeout: FADE_SLACK_MS });
  const rec = await launchRecord(page);
  expect(rec.shown, "the launch screen was up when the app became ready").toBe(true);
  expect(rec.markParts, "it carried the whole mark").toBe(MARK_PARTS);
  expect(rec.animated, "the loading mark's animation").toBe(true);
  expect(rec.theme).toBe("graphite");
  // A ready app is not held back: only the fade.
  expect(rec.goneAt! - rec.readyAt!).toBeLessThanOrEqual(FADE_SLACK_MS);
  evidence(t, { seenLive, record: rec });
});

test("launch-screen-saved-theme", async () => {
  const t = "launch-screen-saved-theme";
  // Two launches (save the theme, then open on it): more than the default 30 s on a loaded runner.
  test.setTimeout(120_000);
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  // The owner picked Daylight last run: what settings/theme.ts saves (the theme, the window colour).
  await first.page.evaluate(() => {
    window.localStorage.setItem("aftermath.theme", "daylight");
    (window as unknown as { aftermathShell?: { setWindowBackground?: (c: string) => void } }).aftermathShell?.setWindowBackground?.("#ffffff");
  });
  await closeApp(tr, { launched: first } as P10Env);
  const again = await launchP10(h);
  tr.apps.push(again);
  const windowBackground = await again.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBackgroundColor() ?? null);
  // A second launch is fast: the launch screen may be gone before the runner attaches. Its look is
  // read when it is still there; the record (taken as it left) is the proof either way.
  const seenLive = await again.page
    .waitForSelector(`${LAUNCH} svg path`, { state: "attached", timeout: 5_000 })
    .then(() => true, () => false);
  const look = seenLive ? await launchLook(again.page).catch(() => null) : null;
  expect(windowBackground?.toLowerCase(), "the window opens in the saved theme's background").toBe("#ffffff");
  if (look !== null) {
    expect(look.theme).toBe("daylight");
    expect(look.background).toBe("rgb(255, 255, 255)");
  }
  await connected(again.page);
  await expect(again.page.locator(LAUNCH)).toHaveCount(0, { timeout: FADE_SLACK_MS });
  const rec = await launchRecord(again.page);
  expect(rec.shown).toBe(true);
  expect(rec.theme, "the saved theme was on <html> while the launch screen showed").toBe("daylight");
  evidence(t, { windowBackground, seenLive, look, record: rec });
});

test("launch-screen-motion", async () => {
  const t = "launch-screen-motion";
  const { page } = await launchTracked(tr, homeOf(tr));
  const animations = () =>
    page.evaluate((sel) =>
      document
        .querySelector(sel)!
        .getAnimations({ subtree: true })
        .map((a) => {
          const timing = a.effect?.getComputedTiming();
          return { name: (a as CSSAnimation).animationName, durationMs: Number(timing?.duration ?? 0), iterations: timing?.iterations ?? null };
        }),
    LAUNCH);
  await setReducedMotion(page, false);
  await openLaunch(page, true);
  const moving = await animations();
  expect(moving.map((a) => a.name).sort(), "the loading mark's own keyframes").toEqual(LOADING_ANIMATIONS);
  for (const a of moving) {
    expect(a.durationMs, `${a.name}: the loading cycle`).toBe(LOADING_CYCLE_MS);
    expect(a.iterations, `${a.name}: keeps going while the app loads`).toBe(Infinity);
  }
  await setReducedMotion(page, true);
  await openLaunch(page, true);
  const still = await animations();
  const ring = await page.evaluate((sel) => getComputedStyle(document.querySelector(`${sel} .am-mark-ring`)!).strokeDashoffset, LAUNCH);
  expect(still, "Reduce Motion: nothing moves").toEqual([]);
  expect(ring, "the mark shows whole").toBe("0px");
  await openLaunch(page, false);
  await expect(page.locator(LAUNCH)).toHaveCount(0);
  evidence(t, { moving, still });
});

test("launch-screen-every-theme", async () => {
  const t = "launch-screen-every-theme";
  const { page } = await launchTracked(tr, homeOf(tr));
  await setReducedMotion(page, true);
  const looks: Record<string, unknown> = {};
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await openLaunch(page, true);
    const look = await launchLook(page);
    expect(look.background, `${theme.id}: the theme's own background`).toBe(look.themeBackground);
    expect(look.covers, `${theme.id}: the whole window`).toBe(true);
    expect(look.parts, `${theme.id}: the whole mark`).toBe(MARK_PARTS);
    expect(look.animatedClass, `${theme.id}: the loading mark`).toBe(true);
    expect(look.text, `${theme.id}: no text`).toBe("");
    expect(look.width, `${theme.id}: a small mark`).toBeGreaterThanOrEqual(64);
    expect(look.width).toBeLessThanOrEqual(72);
    expect(Math.abs(look.centre.dx), `${theme.id}: centred`).toBeLessThanOrEqual(1);
    expect(Math.abs(look.centre.dy)).toBeLessThanOrEqual(1);
    expect(look.markColour, `${theme.id}: the muted foreground`).toBe(look.muted);
    expect(look.markColour, `${theme.id}: the mark is not the background`).not.toBe(look.background);
    await screenshot(page, t, theme.id);
    looks[theme.id] = look;
  }
  await openLaunch(page, false);
  evidence(t, looks);
});
