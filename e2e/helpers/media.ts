import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Real media bytes, committed. Sources (ffmpeg 8.0.1, Homebrew):
 * - red.png:   `ffmpeg -f lavfi -i color=c=red:s=64x48 -frames:v 1 red.png`
 * - photo.jpg: `ffmpeg -f lavfi -i testsrc=s=160x120 -frames:v 1 photo.jpg`
 * - clip.webm: `ffmpeg -f lavfi -i testsrc=s=160x120:r=10 -t 2 -c:v libvpx-vp9 -b:v 40k clip.webm`
 * - clip.mp4:  `ffmpeg -f lavfi -i testsrc=s=160x120:r=10 -t 2 -c:v libx264 -pix_fmt yuv420p -movflags +faststart clip.mp4`
 * - clip.mov:  `ffmpeg -f lavfi -i testsrc=s=160x120:r=10 -t 1 -c:v libx264 -pix_fmt yuv420p -f mov clip.mov` (ftyp `qt  `)
 * - vector.svg: hand-written 64x48 red rect, XML prolog + `<svg>`.
 */
export const MEDIA_DIR = resolve(here, "../fixtures/media");
export const media = (name: string): string => join(MEDIA_DIR, name);

const SHA_PREFIX_HEX = 12;
const ATTACHMENTS_DIR = "attachments";
const DB_FILE = "aftermath.db";
/** What `shots/fake.png` holds: text, not an image. */
export const FAKE_PNG_TEXT = "not an image";

/** First 12 hex of the sha256 of a file or bytes: the only digest form evidence may hold. */
export const sha12 = (input: string | Buffer): string =>
  createHash("sha256")
    .update(typeof input === "string" ? readFileSync(input) : input)
    .digest("hex")
    .slice(0, SHA_PREFIX_HEX);

/** A file for the page: from disk (`path`), or in-memory `bytes` with a `name`. */
export type PageFile = { path?: string; name?: string; bytes?: Buffer; mime: string };

const serialise = (files: PageFile[]) =>
  files.map((f) => ({
    name: f.name ?? basename(f.path ?? "file"),
    mime: f.mime,
    b64: (f.bytes ?? readFileSync(f.path!)).toString("base64"),
  }));

/** Builds a `DataTransfer` of real `File`s in the page and drops it on `testId`. */
export async function dropFiles(page: Page, testId: string, files: PageFile[]): Promise<void> {
  await page.evaluate(
    ({ testId, files }) => {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (el === null) throw new Error(`no ${testId}`);
      const dt = new DataTransfer();
      for (const f of files) {
        const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
        dt.items.add(new File([bytes], f.name, { type: f.mime }));
      }
      for (const type of ["dragenter", "dragover", "drop"]) {
        el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      }
    },
    { testId, files: serialise(files) },
  );
}

/** Dispatches a `paste` carrying real `File`s on `testId`. */
export async function pasteFiles(page: Page, testId: string, files: PageFile[]): Promise<void> {
  await page.evaluate(
    ({ testId, files }) => {
      const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      if (el === null) throw new Error(`no ${testId}`);
      el.focus();
      const dt = new DataTransfer();
      for (const f of files) {
        const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
        dt.items.add(new File([bytes], f.name, { type: f.mime }));
      }
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    { testId, files: serialise(files) },
  );
}

/** `http://127.0.0.1:<port>`: the server's HTTP origin, from the renderer's `serverUrl`. */
export async function httpOrigin(page: Page): Promise<string> {
  const serverUrl = await page.evaluate(
    () => (window as unknown as { aftermath: { serverUrl: string } }).aftermath.serverUrl,
  );
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.origin;
}

export type FilesResponse = { status: number; headers: Record<string, string>; body: Buffer };

/** One raw HTTP request from Node; the path is sent byte-for-byte, never normalised. */
export async function fetchFiles(
  page: Page,
  relUrl: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<FilesResponse> {
  const origin = new URL(await httpOrigin(page));
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: origin.hostname,
        port: Number(origin.port),
        path: relUrl,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
          }
          resolvePromise({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** The element's `currentSrc` as `/files?cap=…`. Test memory only: never write it to evidence. */
export async function capUrlOf(locator: Locator): Promise<string> {
  const src = await locator.evaluate((el) => (el as HTMLImageElement | HTMLVideoElement).currentSrc);
  const url = new URL(src);
  return `${url.pathname}${url.search}`;
}

/**
 * `shots/` with the fixtures, `shots/fake.png` (text), `<repo>/../outside.png` (a real PNG)
 * and `shots/escape.png`, a symlink to it.
 */
export function seedMediaRepo(repo: string): void {
  const shots = join(repo, "shots");
  mkdirSync(shots, { recursive: true });
  copyFileSync(media("red.png"), join(shots, "screen.png"));
  copyFileSync(media("photo.jpg"), join(shots, "photo.jpg"));
  copyFileSync(media("clip.webm"), join(shots, "clip.webm"));
  copyFileSync(media("clip.mp4"), join(shots, "clip.mp4"));
  writeFileSync(join(shots, "fake.png"), FAKE_PNG_TEXT);
  copyFileSync(media("red.png"), join(repo, "..", "outside.png"));
  symlinkSync("../../outside.png", join(shots, "escape.png"));
}

/**
 * Files under `attachments/`: pending ones flat, `.partial/<id>` and a sent one's
 * `<threadId>/<id>.<ext>` (its thread's folder) prefixed by their folder.
 */
export function attachmentFiles(dataDir: string): string[] {
  const dir = join(dataDir, ATTACHMENTS_DIR);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (lstatSync(path).isDirectory()) {
      for (const p of readdirSync(path)) out.push(`${entry}/${p}`);
      continue;
    }
    out.push(entry);
  }
  return out;
}

export type AttachmentRow = {
  id: string;
  threadId: string | null;
  turnId: string | null;
  kind: string;
  mime: string;
  size: number;
  createdAt: string;
};

/** Every `attachments` row, read-only. */
export function attachmentRows(dataDir: string): AttachmentRow[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id, thread_id AS threadId, turn_id AS turnId, kind, mime, size, created_at AS createdAt FROM attachments",
      )
      .all() as AttachmentRow[];
  } finally {
    db.close();
  }
}
