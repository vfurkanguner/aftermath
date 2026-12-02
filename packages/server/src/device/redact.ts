/**
 * Absolute host paths in a tool's stderr, replaced before the agent sees it (fix round 2; device
 * final wave: by lookbehind, vectors in `e2e/fixtures/redaction-vectors.json`).
 *
 * - A `file://` URL goes whole (`file:///Users/…`, `file://localhost/Users/…`).
 * - Any other `/` starts a host path unless the character before it belongs to a word, a relative
 *   path or a URL (`[\w.~%+\-/\\]`): so a path after a space, a quote, a backtick, a bracket, `<`,
 *   `=`, `,`, `;`, `|` or `:` (`error:/Users/…`) goes, and `https://host/path`, `//host/path`,
 *   `relative/path` and `~/path` stay. The path ends at whitespace, a quote, a backtick, a bracket,
 *   `<`, `>`, `,`, `;`, `|` or `:`; a path's own `:` (`/a/b.swift:12`) starts the next token.
 */
const FILE_URL = /\bfile:\/\/[^\s'"`<>()[\]{},;|]*/gi;
const HOST_PATH = /(?<![\w.~%+\-/\\])\/(?!\/)[^\s'"`<>()[\]{},;|:]+/g;
const FILE_URL_REDACTED = "file://<path>";
const PATH_REDACTED = "<path>";

export const redactHostPaths = (text: string): string => text.replace(FILE_URL, FILE_URL_REDACTED).replace(HOST_PATH, PATH_REDACTED);
