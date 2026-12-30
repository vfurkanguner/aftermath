import {
  DRAW_SETTLE_MS,
  DRAW_TIMEOUT_MS,
  drawingPixels,
  drawLoadedPage,
  frameFolder,
  type PageDrawing,
  type PageSize,
  paperPixels,
  PRINT_NUMBERS,
  type PrintPaper,
  sizePage,
} from "@aftermath/contracts";
import { type Session, session, type WebContents, WebContentsView } from "electron";

/*
 * Makes a PDF or a picture of a page the server holds (an artifact, or HTML an agent wrote) for the
 * server's `print-page` and `draw-page`: a page of its own, in no window (the Dock and a quit count windows), loads the page's frame URL and prints it.
 * What an agent wrote is not trusted: the page has a session apart, no preload and no Node, and may load its
 * own files and nothing else, so it reaches neither the network nor this Mac's servers.
 */

const PARTITION = "aftermath-print";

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

const cdpOf =
  (page: WebContents) =>
  (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    page.debugger.sendCommand(method, params);

/** Loads the page at a frame path in a page of its own, `size` CSS pixels, and closes it once `work` is done; null when either failed. */
const withPage = async <A>(port: number, path: string, size: PageSize, drawn: boolean, work: (page: WebContents) => Promise<A>): Promise<A | null> => {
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
      timer = setTimeout(() => reject(new Error("timeout")), DRAW_TIMEOUT_MS);
    });
    const made = async (): Promise<A> => {
      if (drawn) {
        // Sized before the page loads, which needs a page there: its own scripts see the size at once.
        await webContents.loadURL("about:blank");
        webContents.debugger.attach();
        await sizePage({ cdp: cdpOf(webContents) }, size, 1);
      }
      await webContents.loadURL(`http://127.0.0.1:${port}${path}`);
      await new Promise((go) => setTimeout(go, DRAW_SETTLE_MS));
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

export const printPage = (port: number, path: string, paper: PrintPaper): Promise<string | null> =>
  withPage(port, path, paperPixels(paper), false, async (page) => {
    const pdf = await page.printToPDF({
      pageSize: { width: paper.width, height: paper.height },
      landscape: paper.landscape,
      margins: { top: paper.margin, bottom: paper.margin, left: paper.margin, right: paper.margin },
      printBackground: true,
      preferCSSPageSize: paper.own,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
      ...(paper.numbers ? { displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: PRINT_NUMBERS } : {}),
    });
    return pdf.toString("base64");
  });

/** The world of a picture's scripts, apart from the page's own. */
const WORLD = 1001;

/** A picture of the page, or of one element of it: a PNG in base64, or an SVG's text. */
export const drawPage = (port: number, path: string, d: PageDrawing): Promise<string | null> =>
  withPage(port, path, drawingPixels(d), true, (page) =>
    drawLoadedPage({ cdp: cdpOf(page), run: <A>(code: string) => page.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]) as Promise<A> }, d),
  );
