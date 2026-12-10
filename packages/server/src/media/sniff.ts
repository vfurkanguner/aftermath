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

export interface Classified {
  readonly kind: AttachmentKind;
  readonly mime: string;
  /** The stored file's extension (no dot); the agent opens the file by it. */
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
      return { kind: "file", mime: found.mime, ext: found.ext };
    }
  }
  if (looksLikeText(head, cut)) {
    const mime = (Object.hasOwn(TEXT_MIME_BY_EXT, ext) ? TEXT_MIME_BY_EXT[ext] : undefined) ?? "text/plain";
    return { kind: "text", mime, ext: ext === "" ? "txt" : ext };
  }
  return { kind: "file", mime: "application/octet-stream", ext: ext === "" ? "bin" : ext };
};

/**
 * A PDF's page count: the larger of its page objects (`/Type /Page`, not `/Pages`) and the biggest
 * `/Count` of a page tree. Rough: a compressed object stream hides both, so 0 means "unknown",
 * never "empty".
 */
export const pdfPageCount = (bytes: Uint8Array): number => {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  let count = 0;
  for (const m of text.matchAll(/\/Count\s+(\d{1,7})/g)) count = Math.max(count, Number(m[1]));
  return Math.max(pages, count);
};
