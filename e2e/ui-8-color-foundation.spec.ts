// UI 8: the colour and illustration foundation (docs/superpowers/specs/2026-12-08-design-system.md,
// "Added by UI 8"), on the real built app in a diagnostics run (the gallery's colour section).
<<<<<<< HEAD
//  - ds-color-every-theme: in all ten themes the eight hues are eight distinct colours, each hue's
//    text reads at 4.5:1 on its tint, tinted icons at 3:1 on their tile, avatars' initials at
//    4.5:1 on their fill; every illustration draws, at its scale size, hidden from assistive tech.
//    One screenshot of the palette and one of the illustrations per theme.
//  - theme-reset-leaves-another-theme / theme-reset-next-test-has-the-launch-theme (E2E speed 2, in
//    order on one worker): a theme of the other scheme left on the shared app is gone for the next
//    test: the launch theme and scheme are on the root and its tokens resolve as at launch.
//
// Safety: scratch homes only, hidden windows, no agent turn.
//
// One app per worker (helpers/shared-app.ts): the test only reads the gallery's colour section,
// puts themes on the root without storing them and writes nothing to the data dir; the shared
// fixture's reset closes the gallery and puts the launch theme back.
import { applyTheme, closeGallery, DS_HUES, DS_ILLUSTRATIONS, DS_THEMES, openGallery } from "./helpers/design-system";
import { p10 } from "./helpers/phase10";
import { expect, test } from "./helpers/shared-app";
=======
//  - ds-color-smoke: in one theme (graphite, the default) on the real app, the eight hues are eight
//    distinct colours, each hue's text reads at 4.5:1 on its tint, tinted icons at 3:1 on their
//    tile, avatars' initials at 4.5:1 on their fill; every illustration draws, at its scale size,
//    hidden from assistive tech, on its hue's tint. One screenshot of the palette and one of the
//    illustrations. Every theme is measured by apps/web/src/design/theme-gallery.test.tsx (vitest,
//    the gallery rendered and its tokens resolved per theme of THEMES).
//
// Safety: scratch homes only (`homeOf`), hidden windows, no agent turn.
import { expect, test } from "@playwright/test";
import { closeGallery, DS_HUES, DS_ILLUSTRATIONS, openGallery } from "./helpers/design-system";
import { disposeTracker, homeOf, launchTracked, newTracker, p10 } from "./helpers/phase10";
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7

const { evidence, record, writeReport, screenshot } = p10;

test.afterEach(async ({ shared }, info) => {
  if (info.status !== "passed") await screenshot(shared.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
});
test.afterAll(() => writeReport());

/** Each illustration's own hue (`DRAWINGS` in apps/web/src/components/ui/illustration.tsx). */
const ILLUSTRATION_HUE: Readonly<Record<string, string>> = {
  welcome: "amber",
  signIn: "blue",
  phonePairing: "teal",
  machines: "violet",
  emptyBoard: "orange",
  emptyChats: "pink",
  noResults: "blue",
  noChanges: "green",
  error: "red",
  allDone: "green",
};

type Pair ={ readonly id: string; readonly fg: number[]; readonly bg: number[] };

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

<<<<<<< HEAD
test("ds-color-every-theme", async ({ shared }) => {
  const { page } = shared;
=======
test("ds-color-smoke", async () => {
  const { page } = await launchTracked(tr, homeOf(tr));
>>>>>>> cdf5be8d46baba6fb0a9c8c4b645c831059244a7
  const gallery = await openGallery(page);
  const minimum: Record<string, number> = {};
  const backdrops: Record<string, string> = {};
  // The default theme, as launched: the other nine are the vitest component test's.
  for (const theme of [{ id: "graphite" }]) {
    // A theme switch starts colour transitions (Badge's `transition-[color]`): measure once they end.
    // Reading a computed style first flushes the style change, so the transitions exist to wait on.
    await page.evaluate(async () => {
      for (const el of document.querySelectorAll('[data-testid="design-gallery"] [data-slot]')) void getComputedStyle(el).color;
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)))
          .map((a) => a.finished.catch(() => undefined)),
      );
    });
    // Each element's text colour on its own background, as RGB through a canvas (resolves color-mix).
    const pairs = await page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      const rgb = (color: string): number[] => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      };
      const read = (sel: string, kind: string) =>
        [...document.querySelectorAll<HTMLElement>(sel)].map((el) => {
          const cs = getComputedStyle(el);
          return { id: `${kind}:${el.dataset.hue}`, fg: rgb(cs.color), bg: rgb(cs.backgroundColor) };
        });
      // Each illustration's backdrop disc: the tint of its hue (`fill="var(--hue-x-bg)"`), resolved.
      const backdrops = [...document.querySelectorAll<SVGSVGElement>('[data-testid="ds-illustrations"] svg[data-slot="illustration"]')].map((svg) => ({
        name: svg.dataset.illustration ?? "",
        fill: rgb(getComputedStyle(svg.querySelector("circle")!).fill).join(","),
      }));
      return {
        backdrops,
        hues: read('[data-testid="ds-palette"] > [data-testid^="ds-hue-"]', "hue"),
        badges: read('[data-testid="ds-badges"] [data-slot="badge"]', "badge"),
        tiles: read('[data-testid="ds-tinted-icons"] [data-slot="tinted-icon"]', "tile"),
        avatars: read('[data-testid="ds-avatars"] [data-slot="avatar"]', "avatar"),
      };
    });
    expect(pairs.hues.map((p) => p.id), theme.id).toEqual(DS_HUES.map((h) => `hue:${h}`));
    expect(new Set(pairs.hues.map((p) => p.fg.join(","))).size, `${theme.id}: eight distinct hues`).toBe(DS_HUES.length);
    const text: Pair[] = [...pairs.hues, ...pairs.badges, ...pairs.avatars];
    for (const p of text) expect(contrast(p.fg, p.bg), `${theme.id} ${p.id} text`).toBeGreaterThanOrEqual(4.5);
    for (const p of pairs.tiles) expect(contrast(p.fg, p.bg), `${theme.id} ${p.id} icon`).toBeGreaterThanOrEqual(3);
    minimum[theme.id] = Math.min(...text.map((p) => contrast(p.fg, p.bg)));
    // Every primitive of the section is there: a badge per hue, the tile rows, the avatar rows.
    expect(pairs.badges.map((p) => p.id), `${theme.id} badges`).toEqual(DS_HUES.map((h) => `badge:${h}`));
    expect(pairs.tiles.length, `${theme.id} tinted icons`).toBe(DS_HUES.length + 4);
    expect(pairs.avatars.length, `${theme.id} avatars`).toBe(8 + 4);

    // Illustrations recolour with the theme: each backdrop is its hue's tint in this theme (the
    // palette tile of the same hue has the same background).
    const tintOf = new Map(pairs.hues.map((p) => [p.id.slice("hue:".length), p.bg.join(",")]));
    expect(pairs.backdrops.map((b) => b.name), theme.id).toEqual([...DS_ILLUSTRATIONS]);
    for (const b of pairs.backdrops) {
      expect(b.fill, `${theme.id} ${b.name} backdrop is the ${ILLUSTRATION_HUE[b.name]} tint`).toBe(tintOf.get(ILLUSTRATION_HUE[b.name]!));
    }
    backdrops[theme.id] = pairs.backdrops[0]!.fill;

    // Every illustration draws at md (128×96), decorative.
    for (const name of DS_ILLUSTRATIONS) {
      const svg = gallery.getByTestId(`ds-illustration-${name}`);
      await expect(svg, `${theme.id} ${name}`).toHaveAttribute("aria-hidden", "true");
      const box = await svg.boundingBox();
      expect(box && [Math.round(box.width), Math.round(box.height)], `${theme.id} ${name} size`).toEqual([128, 96]);
    }

    await gallery.getByTestId("ds-color").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await screenshot(page, "ds-color-smoke", `${theme.id}-palette`);
    await gallery.getByTestId("ds-illustrations").evaluate((el) => el.scrollIntoView({ block: "end" }));
    await screenshot(page, "ds-color-smoke", `${theme.id}-illustrations`);
  }
  evidence("ds-color-smoke", { minTextContrast: minimum, welcomeBackdrop: backdrops });
  await closeGallery(page);
});

// The shared app's theme reset (helpers/shared-app.ts), two tests in order on one worker: the first
// leaves a theme of the other scheme on the root (as ds-color-every-theme leaves its last theme),
// the second finds the launch theme back, in the root's attributes and in what the tokens resolve to.
test.describe("shared-app-theme-reset", () => {
  test.describe.configure({ mode: "serial" });
  type Look = { theme: string | null; scheme: string | null; body: string; hueBlueBg: string };
  const lookOf = (page: import("@playwright/test").Page): Promise<Look> =>
    page.evaluate(() => {
      const root = document.documentElement;
      return {
        theme: root.getAttribute("data-theme"),
        scheme: root.getAttribute("data-scheme"),
        body: getComputedStyle(document.body).backgroundColor,
        // A probe resolves the token (the custom property itself reads as its unresolved text).
        hueBlueBg: (() => {
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;visibility:hidden;transition:none;background-color:var(--hue-blue-bg)";
          document.body.append(probe);
          const value = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return value;
        })(),
      };
    });
  let launchLook: Look | undefined;
  let dirtyPid: number | undefined;

  test("theme-reset-leaves-another-theme", async ({ shared }) => {
    const { page, start } = shared;
    dirtyPid = shared.app.process().pid;
    launchLook = await lookOf(page);
    const other = DS_THEMES.find((t) => t.scheme !== start.scheme && t.id !== start.theme) ?? DS_THEMES.find((t) => t.id !== start.theme)!;
    await openGallery(page);
    await applyTheme(page, other);
    const dirty = await lookOf(page);
    expect(dirty.theme).toBe(other.id);
    expect(dirty.hueBlueBg, `${other.id} resolves its own tokens`).not.toBe(launchLook.hueBlueBg);
    evidence("theme-reset-leaves-another-theme", { launch: launchLook, left: dirty });
  });

  test("theme-reset-next-test-has-the-launch-theme", async ({ shared }) => {
    const { page } = shared;
    expect(shared.app.process().pid, "the same app, not a new launch").toBe(dirtyPid);
    await expect(page.getByTestId("design-gallery")).toHaveCount(0);
    // Polled: a colour transition started by the reset may still be easing.
    await expect.poll(() => lookOf(page), { message: "the launch theme, scheme and colours are back", timeout: 5_000 }).toEqual(launchLook);
    evidence("theme-reset-next-test-has-the-launch-theme", { now: await lookOf(page) });
  });
});
