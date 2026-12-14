// UI v2 polish works in every theme (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1),
// on the real built app in a diagnostics run (the gallery, `apps/web/src/design/gallery.tsx`).
<<<<<<< HEAD
//  - ui-v2-polish-every-theme: in each of the ten themes the lit primary button is white on a dark
//    scheme and near-black on a light one, its words read (4.5:1); the selected row draws the
//    gradient and its hairline; the content surface (`<main>`) has its top light; running wears the
//    signal (the theme's tint toward its text), as docs/design/ui-v2/ui.css draws them.
//  - ui-v2-no-undefined-token: in each theme every custom property the app's stylesheets read with
//    no fallback resolves on the root (the `--fail` case), apart from the ones set at run time.
//  - shared-app-close-leaves-no-process (E2E speed 2): the shared app's close leaves none of the
//    app's processes running, without killing any.
//
// Safety: scratch homes only, hidden windows, no agent turn.
//
// One app per worker (helpers/shared-app.ts): both tests only read the gallery and the root's
// computed styles, put themes on the root without storing them and write nothing to the data dir;
// the shared fixture's reset closes the gallery and puts the launch theme back.
import { type Page } from "@playwright/test";
import { applyTheme, closeGallery, DS_THEMES, openGallery } from "./helpers/design-system";
import { connected, launchP10, p10, seedP10Home } from "./helpers/phase10";
import { closeAndVerify, expect, test, type SharedApp } from "./helpers/shared-app";
=======
//  - ui-v2-polish-smoke: in one theme (graphite, the default) on the real app, one launch: the lit
//    primary button is white, its words read (4.5:1); the selected row draws the gradient and its
//    hairline; the content surface (`<main>`) has its top light; running wears the signal (the
//    theme's tint toward its text), as docs/design/ui-v2/ui.css draws them. Then every custom
//    property the app's compiled stylesheets read with no fallback resolves on the root (the
//    `--fail` case), apart from the ones set at run time, and the polish's own tokens are set.
//    Every theme is measured by apps/web/src/design/theme-gallery.test.tsx and token-check.test.ts
//    (vitest, per theme of THEMES).
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn.
import { expect, test, type Page } from "@playwright/test";
import { closeGallery, openGallery } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10 } from "./helpers/phase10";
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7

const { evidence, record, writeReport, screenshot } = p10;

test.afterEach(async ({ shared }, info) => {
  if (info.status !== "passed") await screenshot(shared.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
});
test.afterAll(() => writeReport());

<<<<<<< HEAD
const launchGallery = async (shared: SharedApp): Promise<Page> => {
  await openGallery(shared.page);
  return shared.page;
};

/**
 * Puts a theme on and waits out the colour transitions it starts (Button eases its background over
 * --motion-fast): read at once, a light theme's button is still on its way from the dark one's white.
 */
const switchTheme = async (page: Page, theme: (typeof DS_THEMES)[number]): Promise<void> => {
  await applyTheme(page, theme);
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
};

=======
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7
const contrast = (a: readonly number[], b: readonly number[]): number => {
  const lum = (c: readonly number[]) => {
    const [r, g, b2] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/** What the polish draws in the current theme, read from the rendered elements. */
const polish = (page: Page) =>
  page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgb = (color: string): [number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!];
    };
    // A token's colour as the browser computes it (resolves var() and color-mix).
    const token = (name: string): [number, number, number] => {
      const probe = document.createElement("span");
      probe.style.color = name.startsWith("--") ? `var(${name})` : name;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return rgb(c);
    };
    const button = getComputedStyle(document.querySelector('[data-testid="ds-primary-lit"]')!);
    const row = document.querySelector('[data-testid="ds-list"] [data-selected]');
    const running = document.querySelector('[data-testid="ds-status-running"]')!;
    return {
      litBg: rgb(button.backgroundColor),
      litFg: rgb(button.color),
      litFill: button.backgroundImage,
      selectedRow: row === null ? null : getComputedStyle(row).backgroundImage,
      selectedEdge: row === null ? null : getComputedStyle(row).boxShadow,
      mainLight: getComputedStyle(document.querySelector("main")!).backgroundImage,
      running: rgb(getComputedStyle(running).color),
      signal: token("color-mix(in srgb, var(--tint) 64%, var(--text))"),
      info: token("--status-info-fg"),
    };
  });

<<<<<<< HEAD
test("ui-v2-polish-every-theme", async ({ shared }) => {
  const page = await launchGallery(shared);
  const gallery = page.getByTestId("design-gallery");
  const lit = gallery.getByTestId("ds-primary-lit");
  await expect(lit).toHaveText("Ship");
  const perTheme: Record<string, { lit: string; words: number }> = {};
  for (const theme of DS_THEMES) {
    await switchTheme(page, theme);
    await expect(lit, theme.id).toBeVisible();
    const p = await polish(page);
    if (theme.scheme === "dark") expect(p.litBg, `${theme.id}: the lit primary is white`).toEqual([255, 255, 255]);
    else expect(Math.max(...p.litBg), `${theme.id}: the lit primary is near-black`).toBeLessThan(50);
    expect(p.litFill, `${theme.id}: the lit primary is lit from the top`).toContain("linear-gradient");
    expect(contrast(p.litFg, p.litBg), `${theme.id}: the primary's words read`).toBeGreaterThanOrEqual(4.5);
    expect(p.selectedRow, `${theme.id}: the selected row draws the gradient`).toContain("linear-gradient");
    expect(p.mainLight, `${theme.id}: the content surface has its top light`).toContain("linear-gradient");
    expect(p.selectedEdge, `${theme.id}: the selected row's hairline`).toContain("inset");
    expect(p.running, `${theme.id}: running wears the signal`).toEqual(p.signal);
    expect(p.running, `${theme.id}: running is apart from info`).not.toEqual(p.info);
    perTheme[theme.id] = { lit: p.litBg.join(","), words: Math.round(contrast(p.litFg, p.litBg) * 10) / 10 };
    await screenshot(page, "ui-v2-polish-every-theme", theme.id);
  }
  evidence("ui-v2-polish-every-theme", { perTheme });
  await closeGallery(page);
});

=======
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7
/*
 * Properties set outside the theme, at run time: Radix's positioning, Tailwind's internals, Shiki,
 * dockview, Streamdown, and the app's own inline ones (`--spread`, `--side-dock-inset`).
 */
const RUNTIME = String.raw`^--(?:radix-|tw-|tw$|shiki-|dv-|sdm-|streamdown-|spread$|side-dock-inset$)`;

<<<<<<< HEAD
test("ui-v2-no-undefined-token", async ({ shared }) => {
  const page = await launchGallery(shared);
=======
test("ui-v2-polish-smoke", async () => {
  const { page } = await launchTracked(tr, homeOf(tr));
  await openGallery(page);
  const gallery = page.getByTestId("design-gallery");
  const lit = gallery.getByTestId("ds-primary-lit");
  await expect(lit).toHaveText("Ship");
  // The default theme, as launched (a dark scheme): the other nine are the vitest component test's.
  const theme = { id: "graphite" };
  const p = await polish(page);
  expect(p.litBg, `${theme.id}: the lit primary is white`).toEqual([255, 255, 255]);
  expect(p.litFill, `${theme.id}: the lit primary is lit from the top`).toContain("linear-gradient");
  expect(contrast(p.litFg, p.litBg), `${theme.id}: the primary's words read`).toBeGreaterThanOrEqual(4.5);
  expect(p.selectedRow, `${theme.id}: the selected row draws the gradient`).toContain("linear-gradient");
  expect(p.mainLight, `${theme.id}: the content surface has its top light`).toContain("linear-gradient");
  expect(p.selectedEdge, `${theme.id}: the selected row's hairline`).toContain("inset");
  expect(p.running, `${theme.id}: running wears the signal`).toEqual(p.signal);
  expect(p.running, `${theme.id}: running is apart from info`).not.toEqual(p.info);
  await screenshot(page, "ui-v2-polish-smoke", theme.id);

  // No token the compiled stylesheets read is undefined (in this theme; token-check.test.ts reads
  // the sources against every theme).
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7
  const missing: Record<string, string[]> = {};
  {
    const gone = await page.evaluate((runtime) => {
      const skip = new RegExp(runtime);
      const declared = new Set<string>();
      const refs = new Set<string>();
      const walk = (rules: CSSRuleList) => {
        for (const rule of [...rules]) {
          if ("cssRules" in rule && (rule as CSSGroupingRule).cssRules) walk((rule as CSSGroupingRule).cssRules);
          const style = (rule as CSSStyleRule).style as CSSStyleDeclaration | undefined;
          if (!style) continue;
          // A theme's tokens live on `:root` (and `:root[data-theme=…]`): those count only through
          // the root's computed style, so a token one theme alone sets is caught in the others.
          const onRoot = ((rule as CSSStyleRule).selectorText ?? "").trim().startsWith(":root");
          for (let i = 0; i < style.length; i++) {
            const prop = style[i]!;
            if (prop.startsWith("--") && !onRoot) declared.add(prop);
            const value = style.getPropertyValue(prop);
            for (const m of value.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) refs.add(m[1]!);
          }
        }
      };
      for (const sheet of [...document.styleSheets]) {
        try {
          walk(sheet.cssRules);
        } catch {
          // A cross-origin sheet cannot be read; the app's own are same-origin.
        }
      }
      const root = getComputedStyle(document.documentElement);
      // A token a stylesheet reads but no theme sets: `--fail` once was one.
      return [...refs].filter((name) => !skip.test(name) && root.getPropertyValue(name).trim() === "" && !declared.has(name));
    }, RUNTIME);
    if (gone.length > 0) missing[theme.id] = gone;
    // The polish's own tokens are set.
    const set = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return ["--danger", "--selected-row", "--content-top-light", "--primary-lit-fill", "--primary-lit", "--primary-lit-foreground", "--status-running-fg"].filter(
        (name) => root.getPropertyValue(name).trim() === "",
      );
    });
    expect(set, `${theme.id}: polish tokens set`).toEqual([]);
  }
  evidence("ui-v2-polish-smoke", { lit: p.litBg.join(","), words: Math.round(contrast(p.litFg, p.litBg) * 10) / 10, missing });
  expect(missing).toEqual({});
  await closeGallery(page);
});

// The shared app's close (helpers/shared-app.ts `closeAndVerify`, what every worker's teardown runs):
// on an app of its own, every process the app had (main, renderer, GPU, utility, server) is gone
// once it returns, nothing had to be killed. The worker's own teardown fails the run when its
// shared app leaves anything (test-results/shared-app-teardowns.jsonl lists each close).
test("shared-app-close-leaves-no-process", async () => {
  test.setTimeout(90_000);
  const home = seedP10Home();
  try {
    const launched = await launchP10(home);
    try {
      await connected(launched.page);
    } catch (error) {
      await closeAndVerify(launched);
      throw error;
    }
    const { pids, left } = await closeAndVerify(launched);
    expect(pids.length, "the app runs more than its main process").toBeGreaterThan(1);
    expect(left, "no process of the app is left after its close").toEqual([]);
    evidence("shared-app-close-leaves-no-process", { processes: pids.length, left: left.length });
  } finally {
    home.cleanup();
  }
});
