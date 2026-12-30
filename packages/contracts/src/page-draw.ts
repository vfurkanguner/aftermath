import type { PrintPaper } from "./app.js";
import { boxScript, svgScript } from "./page-svg.js";

/*
 * How a page the server holds becomes a PDF or a picture (`print-page`, `draw-page`): the same for
 * the desktop main (`apps/desktop/src/print.ts`) and a host's headless Chromium
 * (`packages/server/src/headless-shell/`).
 */

const CSS_INCH = 96;
/** The longest one page may take, from its load to its picture. */
export const DRAW_TIMEOUT_MS = 20_000;
/** After the page is loaded: its scripts draw their charts. */
export const DRAW_SETTLE_MS = 400;
/** A frame URL's path up to its files: `/frame/<cap>/`. */
const FRAME = /^\/frame\/[A-Za-z0-9_-]{16,128}\//;

/** The folder of a frame path on this app's server, as a URL prefix; null for any other path. */
export const frameFolder = (port: number, path: string): string | null => {
  const m = FRAME.exec(path);
  return m === null ? null : `http://127.0.0.1:${port}${m[0]}`;
};

/** The foot of each page, when the paper has numbers. */
export const PRINT_NUMBERS =
  '<div style="width:100%;font-size:8px;color:#777;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>';

export interface PageSize {
  readonly width: number;
  readonly height: number;
}

/** The size a page to be printed lays out at first, in CSS pixels. */
export const paperPixels = (paper: PrintPaper): PageSize => {
  const pixels = (inches: number): number => Math.round(Math.min(40, Math.max(1, inches)) * CSS_INCH);
  return { width: pixels(paper.width), height: pixels(paper.height) };
};

/** The largest side of a picture, in its own pixels, and the tallest page drawn whole. */
const PICTURE_MAX = 16_000;
const PAGE_MAX = 12_000;
const FIRST_HEIGHT = 900;

interface Box extends PageSize {
  readonly x: number;
  readonly y: number;
}

export interface PageDrawing {
  readonly as: "png" | "svg";
  readonly width: number;
  readonly height: number | null;
  readonly selector: string | null;
  readonly scale: number;
  readonly clear?: boolean | undefined;
}

/** The size a page to be drawn lays out at first. */
export const drawingPixels = (d: PageDrawing): PageSize => ({ width: d.width, height: d.height ?? FIRST_HEIGHT });

export interface DrawnPage {
  readonly cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** Runs a script apart from the page's own, which cannot change what it sees. */
  readonly run: <A>(code: string) => Promise<A>;
}

export const sizePage = (page: Pick<DrawnPage, "cdp">, size: PageSize, scale: number): Promise<unknown> =>
  page.cdp("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: scale, mobile: false });

/** A picture of the loaded page, or of one element of it: a PNG in base64, or an SVG's text. */
export const drawLoadedPage = async (page: DrawnPage, d: PageDrawing): Promise<string> => {
  let height = d.height;
  if (height === null) {
    const own = await page.run<number>("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)");
    height = Math.min(PAGE_MAX, Math.max(1, Math.ceil(own)));
    await sizePage(page, { width: d.width, height }, 1);
  }
  const whole: Box = { x: 0, y: 0, width: d.width, height };
  const box = d.selector === null ? whole : await page.run<Box | null>(boxScript(d.selector));
  if (box === null || !(box.width > 0 && box.height > 0)) throw new Error("nothing to draw");
  if (d.as === "svg") return page.run<string>(svgScript(box, d.selector, d.clear === true));
  const scale = Math.min(d.scale, PICTURE_MAX / box.width, PICTURE_MAX / box.height);
  await sizePage(page, { width: d.width, height }, scale);
  if (d.clear === true) await page.cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  const shot = (await page.cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...box, scale: 1 } })) as { readonly data: string };
  return shot.data;
};
