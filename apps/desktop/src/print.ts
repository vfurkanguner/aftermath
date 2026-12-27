import type { PrintPaper } from "@aftermath/contracts";
import { type Session, session, type WebContents, WebContentsView } from "electron";
import { boxScript, svgScript } from "./page-svg.js";

/*
 * Makes a PDF or a picture of a page the server holds (an artifact, or HTML an agent wrote) for the
 * server's `print-page` and `draw-page`: a page of its own, in no window (the Dock and a quit count windows), loads the page's frame URL and prints it.
 * What an agent wrote is not trusted: the page has a session apart, no preload and no Node, and may load its
 * own files and nothing else, so it reaches neither the network nor this Mac's servers.
 */

const CSS_INCH = 96;
const LOAD_MS = 20_000;
/** After the page is loaded: its scripts draw their charts. */
const SETTLE_MS = 400;
const PARTITION = "aftermath-print";
/** A frame URL's path up to its files: `/frame/<cap>/`. */
const FRAME = /^\/frame\/[A-Za-z0-9_-]{16,128}\//;

/** What each page being printed may load: its own folder, by its web contents. */
const allowed = new Map<number, string>();
let ready: Session | undefined;

const printSession = (): Session => {
  if (ready !== undefined) return ready;
  // Not persisted: it lives in memory and goes with the app.
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_, __, answer) => answer(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on("will-download", (event) => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, answer) => {
    const own = details.webContentsId === undefined ? undefined : allowed.get(details.webContentsId);
    answer({ cancel: !(/^(data|blob):/.test(details.url) || (own !== undefined && details.url.startsWith(own))) });
  });
  ready = ses;
  return ses;
};

/** The folder of a frame path on this app's server, as a URL prefix; null for any other path. */
export const frameFolder = (port: number, path: string): string | null => {
  const m = FRAME.exec(path);
  return m === null ? null : `http://127.0.0.1:${port}${m[0]}`;
};

const NUMBERS = '<div style="width:100%;font-size:8px;color:#777;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>';

/** Loads the page at a frame path in a page of its own, `size` CSS pixels, and closes it once `work` is done; null when either failed. */
const withPage = async <A>(port: number, path: string, size: { readonly width: number; readonly height: number }, drawn: boolean, work: (page: WebContents) => Promise<A>): Promise<A | null> => {
  const folder = frameFolder(port, path);
  if (folder === null) return null;
  const view = new WebContentsView({
    // `offscreen`: a page in no window is painted only so.
    webPreferences: { session: printSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, spellcheck: false, backgroundThrottling: false, ...(drawn ? { offscreen: true } : {}) },
  });
  view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
  const { webContents } = view;
  const { id } = webContents;
  allowed.set(id, folder);
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.setAudioMuted(true);
  webContents.on("will-prevent-unload", (event) => event.preventDefault());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), LOAD_MS);
    });
    const made = async (): Promise<A> => {
      if (drawn) {
        // Sized before the page loads, which needs a page there: its own scripts see the size at once.
        await webContents.loadURL("about:blank");
        webContents.debugger.attach();
        await metrics(webContents, size, 1);
      }
      await webContents.loadURL(`http://127.0.0.1:${port}${path}`);
      await new Promise((go) => setTimeout(go, SETTLE_MS));
      return work(webContents);
    };
    return await Promise.race([made(), late]);
  } catch (error) {
    console.error(`[desktop] a page was not ${drawn ? "drawn" : "printed"}: ${error instanceof Error && error.message === "timeout" ? "timeout" : "failed"}`);
    return null;
  } finally {
    clearTimeout(timer);
    allowed.delete(id);
    if (!webContents.isDestroyed()) webContents.close();
  }
};

export const printPage = (port: number, path: string, paper: PrintPaper): Promise<string | null> => {
  const pixels = (inches: number): number => Math.round(Math.min(40, Math.max(1, inches)) * CSS_INCH);
  return withPage(port, path, { width: pixels(paper.width), height: pixels(paper.height) }, false, async (page) => {
    const pdf = await page.printToPDF({
      pageSize: { width: paper.width, height: paper.height },
      landscape: paper.landscape,
      margins: { top: paper.margin, bottom: paper.margin, left: paper.margin, right: paper.margin },
      printBackground: true,
      preferCSSPageSize: paper.own,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
      ...(paper.numbers ? { displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: NUMBERS } : {}),
    });
    return pdf.toString("base64");
  });
};

const metrics = (page: WebContents, size: { readonly width: number; readonly height: number }, scale: number): Promise<unknown> =>
  page.debugger.sendCommand("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: scale, mobile: false });
/** The scripts below run apart from the page's own, which cannot change what they see. */
const WORLD = 1001;
/** The largest side of a picture, in its own pixels, and the tallest page drawn whole. */
const PICTURE_MAX = 16_000;
const PAGE_MAX = 12_000;
const FIRST_HEIGHT = 900;
interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Drawing {
  readonly as: "png" | "svg";
  readonly width: number;
  readonly height: number | null;
  readonly selector: string | null;
  readonly scale: number;
  readonly clear?: boolean | undefined;
}
/** A picture of the page, or of one element of it: a PNG in base64, or an SVG's text. */
export const drawPage = (port: number, path: string, d: Drawing): Promise<string | null> =>
  withPage(port, path, { width: d.width, height: d.height ?? FIRST_HEIGHT }, true, async (page) => {
    const run = <A>(code: string): Promise<A> => page.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]) as Promise<A>;
    let height = d.height;
    if (height === null) {
      const own = await run<number>("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)");
      height = Math.min(PAGE_MAX, Math.max(1, Math.ceil(own)));
      await metrics(page, { width: d.width, height }, 1);
    }
    const whole: Box = { x: 0, y: 0, width: d.width, height };
    const box = d.selector === null ? whole : await run<Box | null>(boxScript(d.selector));
    if (box === null || !(box.width > 0 && box.height > 0)) throw new Error("nothing to draw");
    if (d.as === "svg") return run<string>(svgScript(box, d.selector, d.clear === true));
    const scale = Math.min(d.scale, PICTURE_MAX / box.width, PICTURE_MAX / box.height);
    await metrics(page, { width: d.width, height }, scale);
    if (d.clear === true) await page.debugger.sendCommand("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    const shot = (await page.debugger.sendCommand("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...box, scale: 1 } })) as { readonly data: string };
    return shot.data;
  });
