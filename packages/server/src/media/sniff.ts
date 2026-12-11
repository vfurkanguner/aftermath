import { fileTypeFromBuffer } from "file-type";
import {
  type AttachmentKind,
  MEDIA_TYPES,
  mediaKindOf,
  type MediaKind,
  type MediaMime,
} from "@aftermath/contracts";

/** Bytes of the file head the sniffer needs; callers read this much from an open fd. */
export const SNIFF_BYTES = 4100;

const isMediaMime = (mime: string): mime is MediaMime => Object.hasOwn(MEDIA_TYPES, mime);

/**
 * The real type of a file from its leading bytes, never its name or a declared type.
 * Null for anything outside `MEDIA_TYPES` (QuickTime, SVG, AVIF, text, unknown).
 */
export const sniffHead = async (
  head: Uint8Array,
): Promise<{ mime: MediaMime; kind: MediaKind } | null> => {
  const found = await fileTypeFromBuffer(head);
  if (found === undefined || !isMediaMime(found.mime)) return null;
  const kind = mediaKindOf(found.mime);
  return kind === null ? null : { mime: found.mime, kind };
};

/** Control bytes a text file may hold: tab, LF, VT, FF, CR and ESC (ANSI colours in a log). */
const TEXT_CONTROLS = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1b]);
/** At most this share of other control bytes, so one stray byte does not make a log binary. */
const CONTROL_SHARE_MAX = 0.01;
/** A UTF-8 sequence is at most 4 bytes: the head may cut the last one short. */
const UTF8_TAIL_MAX = 3;

/**
 * Whether bytes read as text: no NUL, valid UTF-8 (a sequence cut by the end of `head` is
 * forgiven when `cut`), and almost no control characters. An empty file is text.
 */
export const looksLikeText = (head: Uint8Array, cut: boolean): boolean => {
  if (head.includes(0)) return false;
  let controls = 0;
  for (const byte of head) if (byte < 0x20 && !TEXT_CONTROLS.has(byte)) controls += 1;
  if (head.byteLength > 0 && controls / head.byteLength > CONTROL_SHARE_MAX) return false;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let trim = 0; trim <= (cut ? UTF8_TAIL_MAX : 0); trim++) {
    try {
      decoder.decode(head.subarray(0, head.byteLength - trim));
      return true;
    } catch {
      // A cut sequence: try without its last byte.
    }
  }
  return false;
};

/** The mime a text file is stored with, by its name; `text/plain` when the name says nothing. */
const TEXT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  json: "application/json", md: "text/markdown", markdown: "text/markdown", csv: "text/csv",
  tsv: "text/tab-separated-values", yaml: "application/yaml", yml: "application/yaml",
  toml: "application/toml", xml: "application/xml", html: "text/html", htm: "text/html",
  svg: "image/svg+xml", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  ts: "text/x-typescript", py: "text/x-python", sh: "text/x-shellscript", sql: "application/sql",
};

/** A file extension safe to store and show (letters and digits, at most 10), lower case; "" if none. */
export const safeExtension = (name: string): string => {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
};

/**
 * Extensions a stored file may keep: inert types that `open` hands to a viewer or editor, never to
 * something that runs it (no `.terminal`, `.command`, `.html`, `.sh`, `.jar`, `.pkg`, `.webloc`,
 * macro-capable office formats…). Anything else is stored as `.txt` (text) or `.bin` (a file); the
 * agent still gets the original name in its prompt.
 */
const STORED_EXTENSIONS = new Set([
  "txt", "log", "md", "json", "jsonl", "ndjson", "csv", "tsv", "yaml", "yml", "toml", "xml", "ini",
  "zip", "gz", "tgz", "tar", "bz2", "xz", "7z", "zst",
  "docx", "xlsx", "pptx", "rtf", "odt", "ods", "odp", "key", "numbers", "pages",
  "heic", "heif", "tif", "tiff", "bmp", "avif", "mov", "mkv", "mp3", "wav", "m4a", "flac", "ogg",
  "sqlite", "db", "parquet",
]);

/** The extension a file is stored with: its own when allow-listed, else the kind's neutral one. */
export const storedExtension = (ext: string, fallback: "txt" | "bin"): string =>
  STORED_EXTENSIONS.has(ext) ? ext : fallback;

export interface Classified {
  readonly kind: AttachmentKind;
  readonly mime: string;
  /** The stored file's extension (no dot), allow-listed (`storedExtension`): `open` must never run it. */
  readonly ext: string;
}

/**
 * Any attachment's kind from its leading bytes (and, for text and unknown binaries, its name for the
 * extension only): the media allow-list first, then a PDF, then any other type the sniffer knows (a
 * zip, an office file…: `file`), then text by content, else `file`.
 * `cut`: the head is a prefix of a longer file.
 */
export const classifyHead = async (head: Uint8Array, name: string, cut: boolean): Promise<Classified> => {
  const found = await fileTypeFromBuffer(head);
  const ext = safeExtension(name);
  if (found !== undefined) {
    if (isMediaMime(found.mime)) {
      const kind = mediaKindOf(found.mime);
      if (kind !== null) return { kind, mime: found.mime, ext: MEDIA_TYPES[found.mime] };
    }
    if (found.mime === "application/pdf") return { kind: "pdf", mime: found.mime, ext: "pdf" };
    // An XML-family type the sniffer names is still text to the agent.
    if (!(found.mime.endsWith("xml") && looksLikeText(head, cut))) {
      return { kind: "file", mime: found.mime, ext: storedExtension(found.ext, "bin") };
    }
  }
  if (looksLikeText(head, cut)) {
    const mime = (Object.hasOwn(TEXT_MIME_BY_EXT, ext) ? TEXT_MIME_BY_EXT[ext] : undefined) ?? "text/plain";
    return { kind: "text", mime, ext: storedExtension(ext, "txt") };
  }
  return { kind: "file", mime: "application/octet-stream", ext: storedExtension(ext, "bin") };
};

/**
 * A PDF's page count: the larger of its page objects (`/Type /Page`, not `/Pages`) and the biggest
 * `/Count` of a page tree node (a dictionary that is `/Type /Pages`; an outline's `/Count` counts
 * bookmarks, not pages). Rough: a compressed object stream hides both, so 0 means "unknown", never
 * "empty".
 */
export const pdfPageCount = (bytes: Uint8Array): number => {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  let count = 0;
  for (const m of text.matchAll(/\/Type\s*\/Pages(?![a-zA-Z])/g)) {
    // The dictionary around this `/Type /Pages`, its own entries only: a page tree node often
    // holds an inherited `/Resources << … >>` before or after its `/Count`.
    const own = ownEntriesAround(text, m.index);
    const found = own === undefined ? null : /\/Count\s+(\d{1,7})/.exec(own);
    if (found !== null) count = Math.max(count, Number(found[1]));
  }
  return Math.max(pages, count);
};

/** How far from a key `ownEntriesAround` looks for its dictionary's ends (a page tree node is small). */
const DICT_SCAN_MAX = 65_536;

/**
 * The top-level text of the `<< … >>` dictionary enclosing `at`, nested dictionaries left out
 * (`<<`/`>>` balanced both ways); undefined when its ends are not found near `at`.
 */
export const ownEntriesAround = (text: string, at: number): string | undefined => {
  let depth = 0;
  let start = -1;
  for (let i = at; i >= 1 && at - i < DICT_SCAN_MAX; i--) {
    const pair = text.slice(i - 1, i + 1);
    if (pair === ">>") {
      depth += 1;
      i -= 1;
    } else if (pair === "<<") {
      if (depth === 0) {
        start = i - 1;
        break;
      }
      depth -= 1;
      i -= 1;
    }
  }
  if (start === -1) return undefined;
  const own: string[] = [];
  depth = 0;
  let from = start;
  for (let i = start; i < text.length - 1 && i - start < DICT_SCAN_MAX; i++) {
    const pair = text.slice(i, i + 2);
    if (pair !== "<<" && pair !== ">>") continue;
    if (depth === 1) own.push(text.slice(from, i));
    depth += pair === "<<" ? 1 : -1;
    i += 1;
    from = i + 1;
    if (depth === 0) return own.join(" ");
  }
  return undefined;
};
