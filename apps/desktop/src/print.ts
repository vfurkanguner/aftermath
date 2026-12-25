import type { PrintPaper } from "@aftermath/contracts";
import { type Session, session, WebContentsView } from "electron";

/*
 * Makes a PDF of a page the server holds (an artifact, or HTML an agent wrote) for the server's
 * `print-page`: a page of its own, in no window (the Dock and a quit count windows), loads the page's frame URL and prints it.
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

export const printPage = async (port: number, path: string, paper: PrintPaper): Promise<string | null> => {
  const folder = frameFolder(port, path);
  if (folder === null) return null;
  const view = new WebContentsView({
    webPreferences: { session: printSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, spellcheck: false, backgroundThrottling: false },
  });
  view.setBounds({ x: 0, y: 0, width: Math.round(Math.min(40, Math.max(1, paper.width)) * CSS_INCH), height: Math.round(Math.min(40, Math.max(1, paper.height)) * CSS_INCH) });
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
    const made = async (): Promise<string> => {
      await webContents.loadURL(`http://127.0.0.1:${port}${path}`);
      await new Promise((go) => setTimeout(go, SETTLE_MS));
      const pdf = await webContents.printToPDF({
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
    };
    return await Promise.race([made(), late]);
  } catch (error) {
    console.error(`[desktop] a page was not printed: ${error instanceof Error && error.message === "timeout" ? "timeout" : "failed"}`);
    return null;
  } finally {
    clearTimeout(timer);
    allowed.delete(id);
    if (!webContents.isDestroyed()) webContents.close();
  }
};
