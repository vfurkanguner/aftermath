import { expect, type Locator, type Page } from "@playwright/test";

/*
 * The design-system gallery (UI 0, `apps/web/src/design/gallery.tsx`): every primitive of
 * `components/ui` on one sheet. Diagnostics runs only; `window.__aftermathGallery(open)` opens it.
 * Shared by the UI audit (one screen per theme) and `ui-0-design-system.spec.ts`.
 */

/** `apps/web/src/settings/theme.ts` (E2E cannot import the app). */
export const DS_THEMES = [
  { id: "graphite", scheme: "dark" },
  { id: "onyx", scheme: "dark" },
  { id: "charcoal", scheme: "dark" },
  { id: "stone", scheme: "dark" },
  { id: "midnight", scheme: "dark" },
  { id: "ember", scheme: "dark" },
  { id: "forest", scheme: "dark" },
  { id: "daylight", scheme: "light" },
  { id: "mist", scheme: "light" },
  { id: "sage", scheme: "light" },
] as const;
export type DsTheme = (typeof DS_THEMES)[number];

/** Every primitive's block in the gallery. */
export const DS_PRIMITIVES = [
  "ds-toolbar",
  "ds-section",
  "ds-switch",
  "ds-card",
  "ds-field-input",
  "ds-segmented",
  "ds-tabs",
  "ds-status",
  "ds-list",
  "ds-context-trigger",
  "ds-empty",
  "ds-stepper",
  "ds-color",
  "ds-palette",
  "ds-tinted-icons",
  "ds-avatars",
  "ds-illustrations",
] as const;

/** `apps/web/src/components/ui/hue.ts` (UI 8). */
export const DS_HUES = ["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"] as const;

/** `apps/web/src/components/ui/illustration.tsx` (UI 8). */
export const DS_ILLUSTRATIONS = ["welcome", "signIn", "phonePairing", "machines", "emptyBoard", "emptyChats", "noResults", "noChanges", "error", "allDone"] as const;

/** `apps/web/src/components/ui/status.tsx`. */
export const DS_TONES = ["info", "success", "warning", "danger", "neutral", "running", "waiting"] as const;

const GALLERY_MS = 10_000;

/** Puts a theme on the root as `settings/theme.ts` does (without persisting it). */
export const applyTheme = (page: Page, theme: DsTheme): Promise<void> =>
  page.evaluate(({ id, scheme }) => {
    document.documentElement.dataset.theme = id;
    document.documentElement.dataset.scheme = scheme;
  }, theme);

export async function openGallery(page: Page): Promise<Locator> {
  await page.evaluate(() => (window as unknown as { __aftermathGallery: (open: boolean) => void }).__aftermathGallery(true));
  const gallery = page.getByTestId("design-gallery");
  await expect(gallery).toBeVisible({ timeout: GALLERY_MS });
  for (const id of DS_PRIMITIVES) await expect(gallery.getByTestId(id).first()).toBeVisible();
  // The dialog opens with `am-scale-in` (from `scale(0.98)`): a measure taken before it ends reads
  // every box about 1% small (14 px as 13.88). Measures start once the open animation is done.
  // Only the dialog's own finite animations: spinners inside it run forever.
  await gallery.evaluate((el) =>
    Promise.all(
      el
        .getAnimations()
        .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)))
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  return gallery;
}

export async function closeGallery(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __aftermathGallery?: (open: boolean) => void }).__aftermathGallery?.(false));
  await expect(page.getByTestId("design-gallery")).toHaveCount(0, { timeout: GALLERY_MS });
}
