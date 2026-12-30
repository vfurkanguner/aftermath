import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { app, type DownloadItem, type Session, session, type WebContents } from "electron";
import type { BrowserDownload } from "../ipc.js";

/*
 * The browser pane's sessions (spec 2026-12-07 §3.2): one persistent partition per project, never
 * the app's own session or a remote host's. Every permission is denied (camera, microphone,
 * location, notifications, HID, serial, USB, screen capture) but a page's clipboard write (its Copy
 * buttons: `navigator.clipboard.writeText`, sanitized text only; reading stays denied), and only web
 * schemes load (DevTools' own schemes excepted).
 *
 * A download is saved as a normal browser does (card 2026-12-15: a cancelled one-time key download
 * was lost for good): straight into ~/Downloads under a free name, never run or opened; the pane
 * shows it (`onBrowserDownload`) with a way to reveal it in Finder.
 */

const PARTITION_PREFIX = "persist:browser-";
const PARTITION_HASH_CHARS = 16;

/** Schemes a page in the browser may request. */
const LOADABLE = new Set(["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", "devtools:", "chrome-devtools:"]);

/** The only permissions a browser page gets (a sanitized clipboard write: Copy buttons). */
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

/** `machine`: the one the tabs' thread works on, when that is another one: its pages share nothing with the project's here. */
export const browserPartition = (projectId: string, machine?: string): string =>
  `${PARTITION_PREFIX}${createHash("sha256").update(machine === undefined ? projectId : `away\n${machine}\n${projectId}`).digest("hex").slice(0, PARTITION_HASH_CHARS)}`;

/** Whether a request a browser page makes may go out (by scheme only). */
export const browserRequestAllowed = (url: string): boolean => {
  try {
    return LOADABLE.has(new URL(url).protocol);
  } catch {
    return false;
  }
};

/** Whether a browser page may have `permission` (asked for or checked). */
export const browserPermissionAllowed = (permission: string): boolean => ALLOWED_PERMISSIONS.has(permission);

// ------------------------------------------------------------ downloads

type DownloadListener = (download: BrowserDownload, contents: WebContents | undefined) => void;

const downloadListeners = new Set<DownloadListener>();
/** Paths of downloads still running: a second one of the same name never takes the same path. */
const reserved = new Set<string>();
let downloadSeq = 0;

/** Follows every browser download (started, then its end); returns the stop. */
export const onBrowserDownload = (listener: DownloadListener): (() => void) => {
  downloadListeners.add(listener);
  return () => downloadListeners.delete(listener);
};

/** A file name safe to put in the folder: no directories, no leading dots, never empty. */
const safeName = (suggested: string): string => {
  const name = basename(suggested.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f:]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return name === "" ? "download" : name;
};

/** `dir/name`, or `dir/stem (n).ext` with the first n that is free (on disk and among running downloads). */
export const freeDownloadPath = (dir: string, suggested: string, taken: (path: string) => boolean): string => {
  const name = safeName(suggested);
  const ext = extname(name);
  const stem = ext === "" ? name : name.slice(0, -ext.length);
  let path = join(dir, name);
  for (let n = 1; taken(path); n += 1) path = join(dir, `${stem} (${n})${ext}`);
  return path;
};

const emitDownload = (download: BrowserDownload, contents: WebContents | undefined): void => {
  for (const l of downloadListeners) {
    try {
      l(download, contents);
    } catch {
      // A listener's failure never stops the download.
    }
  }
};

/**
 * Downloads a page may start in a burst. Saving needs no click-through (as in a normal browser), so
 * a hostile or looping page could otherwise fill ~/Downloads while the pane shows only the latest:
 * past DOWNLOAD_BURST within DOWNLOAD_WINDOW_MS, the extra ones are cancelled (and shown as such).
 */
export const DOWNLOAD_BURST = 5;
export const DOWNLOAD_WINDOW_MS = 10_000;

/** Whether one more download may start now, given the start times of the page's recent ones; prunes `recent`. */
export const admitDownload = (recent: number[], now: number): boolean => {
  while (recent.length > 0 && now - recent[0]! >= DOWNLOAD_WINDOW_MS) recent.shift();
  if (recent.length >= DOWNLOAD_BURST) return false;
  recent.push(now);
  return true;
};

/** Recent download starts per page (`-1`: a download with no page). */
const recentDownloads = new Map<number, number[]>();

/** Saves `item` into the Downloads folder (set before the handler returns: no save dialog). */
const saveDownload = (item: DownloadItem, contents: WebContents | undefined): void => {
  const now = Date.now();
  // Pages whose last download is out of the window hold no state (closed tabs included).
  for (const [id, times] of recentDownloads) if (now - (times.at(-1) ?? 0) >= DOWNLOAD_WINDOW_MS) recentDownloads.delete(id);
  const pageId = contents?.id ?? -1;
  let recent = recentDownloads.get(pageId);
  if (recent === undefined) {
    recent = [];
    recentDownloads.set(pageId, recent);
  }
  if (!admitDownload(recent, now)) {
    item.cancel();
    downloadSeq += 1;
    emitDownload({ id: `download-${downloadSeq}`, name: safeName(item.getFilename()), path: "", state: "cancelled" }, contents);
    return;
  }
  const path = freeDownloadPath(app.getPath("downloads"), item.getFilename(), (p) => reserved.has(p) || existsSync(p));
  reserved.add(path);
  item.setSavePath(path);
  downloadSeq += 1;
  const base = { id: `download-${downloadSeq}`, name: basename(path), path };
  emitDownload({ ...base, state: "progressing" }, contents);
  item.once("done", (_event, state) => {
    reserved.delete(path);
    emitDownload({ ...base, state }, contents);
  });
};

// ------------------------------------------------------------ sessions

const configured = new WeakSet<Session>();

const harden = (ses: Session): void => {
  ses.setPermissionRequestHandler((_contents, permission, callback) => callback(browserPermissionAllowed(permission)));
  ses.setPermissionCheckHandler((_contents, permission) => browserPermissionAllowed(permission));
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on("will-download", (_event, item, contents) => saveDownload(item, contents));
  ses.on("select-hid-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.on("select-serial-port", (event, _ports, _contents, callback) => {
    event.preventDefault();
    callback("");
  });
  ses.on("select-usb-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !browserRequestAllowed(details.url) }));
};

export const hardenOnce = (ses: Session): Session => {
  if (!configured.has(ses)) {
    harden(ses);
    configured.add(ses);
  }
  return ses;
};

/** The project's browser session, hardened once. */
export const browserSession = (projectId: string): Session => hardenOnce(session.fromPartition(browserPartition(projectId)));
