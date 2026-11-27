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

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The markdown without its fenced code blocks (an unclosed fence runs to the end). */
const withoutFences = (markdown: string): string => {
  const kept: string[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const m = FENCE.exec(line);
    if (open === null) {
      if (m) open = { char: m[1]![0]!, length: m[1]!.length };
      else kept.push(line);
    } else if (m && m[1]![0] === open.char && m[1]!.length >= open.length) {
      open = null;
    }
  }
  return kept.join("\n");
};

const CODE_SPAN = /(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;

/**
 * Inline code spans (outside fenced blocks) whose entire content is a local media path,
 * deduped in order. A path in prose without backticks stays text.
 */
export const inlineCodeMediaPaths = (markdown: string): string[] => {
  const found: string[] = [];
  for (const m of withoutFences(markdown).matchAll(CODE_SPAN)) {
    const path = localMediaPath(m[2]!);
    if (path !== null && !found.includes(path)) found.push(path);
  }
  return found;
};
