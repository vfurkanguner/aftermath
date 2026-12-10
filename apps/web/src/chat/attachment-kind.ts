import { type AttachmentKind, textLanguageOf } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";

/*
 * How an attachment of any kind (owner request 2026-12-10) is named and drawn: a Phosphor file
 * icon per kind, and its size in the units the composer and the transcript show.
 */

const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "jar", "dmg", "pkg"]);
const DATA_LANGUAGES = new Set(["json", "jsonc", "json5", "csv", "tsv", "yaml", "toml", "xml"]);
const CONFIG_LANGUAGES = new Set(["ini", "dotenv", "properties"]);
const PROSE_LANGUAGES = new Set(["", "markdown", "mdx", "rst", "asciidoc"]);

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** The file icon for an attachment: by kind, and for text and other files by the name. */
export const fileIconOf = (kind: string | null, name: string): IconName => {
  switch (kind) {
    case "image":
      return "fileImage";
    case "video":
      return "fileVideo";
    case "pdf":
      return "filePdf";
    case "text": {
      const language = textLanguageOf(name);
      if (DATA_LANGUAGES.has(language)) return "fileData";
      if (CONFIG_LANGUAGES.has(language)) return "fileConfig";
      return PROSE_LANGUAGES.has(language) ? "fileText" : "fileCode";
    }
    default:
      return ARCHIVE_EXTENSIONS.has(extensionOf(name)) ? "fileZip" : "file";
  }
};

const KB = 1024;
const MB = KB * KB;
/** `12 B`, `3.4 KB`, `25 MB` (one decimal under 10). */
export const formatBytes = (bytes: number): string => {
  if (bytes < KB) return `${bytes} B`;
  const [value, unit] = bytes < MB ? [bytes / KB, "KB"] : [bytes / MB, "MB"];
  return `${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} ${unit}`;
};

/** A kind's noun in copy ("PDFs up to 25 MB"). */
export const kindNoun = (kind: AttachmentKind | null): string => {
  switch (kind) {
    case "image":
      return "images";
    case "video":
      return "videos";
    case "pdf":
      return "PDFs";
    case "text":
      return "text files";
    default:
      return "files";
  }
};
