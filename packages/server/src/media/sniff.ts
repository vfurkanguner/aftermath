import { fileTypeFromBuffer } from "file-type";
import { MEDIA_TYPES, mediaKindOf, type MediaKind, type MediaMime } from "@aftermath/contracts";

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
