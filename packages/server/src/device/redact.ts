/** Absolute paths in a tool's stderr, replaced before the agent sees it (fix round 2). */
/**
 * A host path: a `/` at the start or after a space, quote, bracket, `=` or (round 4) `:` (`error:/Users/…`),
 * or after `file://` (`file:///Users/…`). A URL's `//host/path` is left alone: the `/` that follows
 * a `:` must not start `//`.
 */
const HOST_PATH = /(^|[\s'"(=]|:(?!\/\/)|\bfile:\/\/)\/(?!\/)[^\s'"()]+/g;
export const redactHostPaths = (text: string): string => text.replace(HOST_PATH, "$1<path>");
