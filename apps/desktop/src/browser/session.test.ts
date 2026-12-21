import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * The browser pane's session (card 2026-12-15): a page's download is saved into ~/Downloads (never
 * cancelled, never opened) and reported to the pane; a page's Copy button may write the clipboard;
 * every other permission stays denied.
 */

const fake = vi.hoisted(() => ({ downloads: "", sessions: new Map<string, unknown>() }));

class FakeSession extends EventEmitter {
  requestHandler: ((wc: unknown, permission: string, cb: (ok: boolean) => void) => void) | null = null;
  checkHandler: ((wc: unknown, permission: string) => boolean) | null = null;
  setPermissionRequestHandler(h: FakeSession["requestHandler"]): void {
    this.requestHandler = h;
  }
  setPermissionCheckHandler(h: FakeSession["checkHandler"]): void {
    this.checkHandler = h;
  }
  setDevicePermissionHandler(): void {}
  setDisplayMediaRequestHandler(): void {}
  webRequest = { onBeforeRequest: (): void => undefined };
}

vi.mock("electron", () => ({
  app: { getPath: (name: string) => (name === "downloads" ? fake.downloads : "/nowhere") },
  session: {
    fromPartition: (p: string) => {
      let s = fake.sessions.get(p);
      if (s === undefined) {
        s = new FakeSession();
        fake.sessions.set(p, s);
      }
      return s;
    },
  },
}));

const { admitDownload, browserSession, DOWNLOAD_BURST, DOWNLOAD_WINDOW_MS, freeDownloadPath, onBrowserDownload } = await import("./session.js");

class FakeItem extends EventEmitter {
  savePath: string | null = null;
  cancelled = false;
  constructor(private readonly filename: string) {
    super();
  }
  getFilename(): string {
    return this.filename;
  }
  setSavePath(p: string): void {
    this.savePath = p;
  }
  cancel(): void {
    this.cancelled = true;
  }
}

let n = 0;
const freshSession = (): FakeSession => browserSession(`project-${++n}`) as unknown as FakeSession;

/** Emits `will-download` as Electron does; returns whether the default (a save dialog / cancel) was prevented. */
const download = (ses: FakeSession, item: FakeItem, contents: unknown = { id: 1 }): boolean => {
  let prevented = false;
  ses.emit("will-download", { preventDefault: () => (prevented = true) }, item, contents);
  return prevented;
};

beforeEach(() => {
  fake.downloads = mkdtempSync(join(tmpdir(), "browser-downloads-"));
});
afterEach(() => {
  rmSync(fake.downloads, { recursive: true, force: true });
});

test("a page's download is saved into the Downloads folder, not cancelled", () => {
  const ses = freshSession();
  const item = new FakeItem("AuthKey_ABC123.p8");
  const prevented = download(ses, item);
  expect(item.cancelled).toBe(false);
  expect(prevented).toBe(false);
  expect(item.savePath).toBe(join(fake.downloads, "AuthKey_ABC123.p8"));
});

test("a download never overwrites a file: it takes the next free name", () => {
  writeFileSync(join(fake.downloads, "key.p8"), "old");
  const ses = freshSession();
  const first = new FakeItem("key.p8");
  const second = new FakeItem("key.p8");
  download(ses, first);
  download(ses, second);
  expect(first.savePath).toBe(join(fake.downloads, "key (1).p8"));
  expect(second.savePath).toBe(join(fake.downloads, "key (2).p8"));
});

test("a suggested name cannot leave the Downloads folder", () => {
  expect(freeDownloadPath("/d", "../../etc/passwd", () => false)).toBe("/d/passwd");
  expect(freeDownloadPath("/d", "..\\..\\evil.sh", () => false)).toBe("/d/evil.sh");
  expect(freeDownloadPath("/d", ".zshrc", () => false)).toBe("/d/zshrc");
  expect(freeDownloadPath("/d", "", () => false)).toBe("/d/download");
});

test("the pane hears of the download when it starts and when it ends, with its tab's contents", () => {
  const seen: Array<{ state: string; name: string; path: string; contents: unknown }> = [];
  const off = onBrowserDownload((d, contents) => seen.push({ state: d.state, name: d.name, path: d.path, contents }));
  const ses = freshSession();
  const contents = { id: 42 };
  const item = new FakeItem("report.pdf");
  download(ses, item, contents);
  item.emit("done", {}, "completed");
  off();
  const path = join(fake.downloads, "report.pdf");
  expect(seen).toEqual([
    { state: "progressing", name: "report.pdf", path, contents },
    { state: "completed", name: "report.pdf", path, contents },
  ]);
});

test("a burst of downloads from one page is capped: the extra ones are cancelled and reported", () => {
  const seen: string[] = [];
  const off = onBrowserDownload((d) => seen.push(`${d.name}:${d.state}`));
  const ses = freshSession();
  const page = { id: 777 };
  const items = Array.from({ length: DOWNLOAD_BURST + 2 }, (_, i) => new FakeItem(`f${i}.bin`));
  for (const item of items) download(ses, item, page);
  // Another page is not held back by the first one's burst.
  const other = new FakeItem("other.bin");
  download(ses, other, { id: 778 });
  off();
  expect(items.slice(0, DOWNLOAD_BURST).every((i) => !i.cancelled && i.savePath !== null)).toBe(true);
  expect(items.slice(DOWNLOAD_BURST).every((i) => i.cancelled && i.savePath === null)).toBe(true);
  expect(other.cancelled).toBe(false);
  expect(seen).toContain(`f${DOWNLOAD_BURST}.bin:cancelled`);
});

test("admitDownload lets downloads through again once the window has passed", () => {
  const recent: number[] = [];
  for (let i = 0; i < DOWNLOAD_BURST; i += 1) expect(admitDownload(recent, 1_000 + i)).toBe(true);
  expect(admitDownload(recent, 2_000)).toBe(false);
  expect(admitDownload(recent, 1_000 + DOWNLOAD_WINDOW_MS)).toBe(true);
});

test("a page may write the clipboard (Copy buttons); reading it and every other permission stay denied", () => {
  const ses = freshSession();
  const asked = (permission: string): boolean => {
    let granted: boolean | null = null;
    ses.requestHandler?.(null, permission, (ok) => (granted = ok));
    return granted === true;
  };
  expect(asked("clipboard-sanitized-write")).toBe(true);
  expect(ses.checkHandler?.(null, "clipboard-sanitized-write")).toBe(true);
  for (const p of ["clipboard-read", "media", "geolocation", "notifications", "hid", "serial", "usb", "openExternal", "fullscreen"]) {
    expect(asked(p)).toBe(false);
    expect(ses.checkHandler?.(null, p)).toBe(false);
  }
});
