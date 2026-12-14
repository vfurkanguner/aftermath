// UI v2 polish works in every theme (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1),
// on the real built app in a diagnostics run (the gallery, `apps/web/src/design/gallery.tsx`).
//  - ui-v2-polish-smoke: in one theme (graphite, the default) on the real app, one launch: the lit
//    primary button is white, its words read (4.5:1); the selected row draws the gradient and its
//    hairline; the content surface (`<main>`) has its top light; running wears the signal (the
//    theme's tint toward its text), as docs/design/ui-v2/ui.css draws them. Then every custom
//    property the app's compiled stylesheets read with no fallback resolves on the root (the
//    `--fail` case), apart from the ones set at run time, and the polish's own tokens are set.
//    Every theme is measured by apps/web/src/design/theme-gallery.test.tsx and token-check.test.ts
//    (vitest, per theme of THEMES).
//  - shared-app-close-leaves-no-process (E2E speed 2): the shared app's close leaves none of the
//    app's processes running, without killing any.
//
// Safety: scratch homes only, hidden windows, no agent turn.
//
// One app per worker (helpers/shared-app.ts): the smoke only reads the gallery and the root's
// computed styles and writes nothing to the data dir; the shared fixture's reset closes the gallery.
import { type Page } from "@playwright/test";
import { closeGallery, openGallery } from "./helpers/design-system";
import { connected, launchP10, p10, seedP10Home } from "./helpers/phase10";
import { closeAndVerify, expect, test } from "./helpers/shared-app";

const { evidence, record, writeReport, screenshot } = p10;

test.afterEach(async ({ shared }, info) => {
  if (info.status !== "passed") await screenshot(shared.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
});
test.afterAll(() => writeReport());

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

/*
 * Properties set outside the theme, at run time: Radix's positioning, Tailwind's internals, Shiki,
 * dockview, Streamdown, and the app's own inline ones (`--spread`, `--side-dock-inset`).
 */
const RUNTIME = String.raw`^--(?:radix-|tw-|tw$|shiki-|dv-|sdm-|streamdown-|spread$|side-dock-inset$)`;

test("ui-v2-polish-smoke", async ({ shared }) => {
  const { page } = shared;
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
    const { pids, left, forced } = await closeAndVerify(launched);
    expect(pids.length, "the app runs more than its main process").toBeGreaterThan(1);
    // Nothing killed: the app quit on its own in time, and none of its processes outlived it.
    expect(forced, "the app quit by itself, its main process was not killed").toBe(false);
    expect(left, "no process of the app is left after its close").toEqual([]);
    evidence("shared-app-close-leaves-no-process", { processes: pids.length, left: left.length, forced });
  } finally {
    home.cleanup();
  }
});
