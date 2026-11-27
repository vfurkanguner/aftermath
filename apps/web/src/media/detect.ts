import { MEDIA_PATH_EXTENSIONS } from "@aftermath/contracts";

const FILE_SCHEME = "file://";
const MAX_PATH_CHARS = 1024;
/** Any `scheme:` prefix: http:, https:, data:, blob:, ... (file:// is stripped before this runs). */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const MEDIA_PATH = new RegExp(
  `^(?:\\/|\\.{1,2}\\/)?[^\\s\`'"<>|?*#~]+\\.(${MEDIA_PATH_EXTENSIONS.join("|")})$`,
  "i",
);

/**
 * A local media path from an agent's text, or null. A `file://` prefix is stripped and the
 * rest percent-decoded; any other scheme, or a path the pattern refuses, is null.
 */
export const localMediaPath = (raw: string): string | null => {
  if (raw.length > MAX_PATH_CHARS * 3) return null;
  const stripped = raw.toLowerCase().startsWith(FILE_SCHEME) ? raw.slice(FILE_SCHEME.length) : raw;
  if (SCHEME.test(stripped)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    return null;
  }
  if (decoded.length > MAX_PATH_CHARS || SCHEME.test(decoded)) return null;
  return MEDIA_PATH.test(decoded) ? decoded : null;
};

/** The part of an mdast node this file reads. */
export interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

/** Node types whose text is never a candidate: fenced/indented code and raw HTML. */
const SKIPPED = new Set(["code", "html"]);

/**
 * The `inlineCode` nodes of a parsed markdown tree whose entire value is a local media
 * path, deduped in order. Block code (fenced or indented, at any nesting depth) is a
 * `code` node, so it is never taken. Paths in prose stay text.
 */
export const inlineCodeMediaPathsOfTree = (root: MdNode): string[] => {
  const found: string[] = [];
  const walk = (node: MdNode): void => {
    if (SKIPPED.has(node.type)) return;
    if (node.type === "inlineCode" && node.value !== undefined) {
      const path = localMediaPath(node.value);
      if (path !== null && !found.includes(path)) found.push(path);
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return found;
};
