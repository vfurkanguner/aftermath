/*
 * The "Open" page's search field: "Open a tool, file or URL". The tools are filtered by name, the
 * chat's project files are matched by path, and text that is a URL opens in the Browser. Pure, so
 * the matching is tested on its own.
 */

/** File matches the page lists at most. */
export const FILE_MATCHES_MAX = 8;

/** Whether `query` names the tool `title` (case-insensitive, by any prefix of a word or a substring). */
export const toolMatches = (title: string, query: string): boolean => {
  const q = query.trim().toLowerCase();
  return q === "" || title.toLowerCase().includes(q);
};

/**
 * Whether every character of `query` appears in `path`, in order (quick open's subsequence rule).
 * Spaces are ignored. Returns a score (lower is better) or null for no match.
 */
const scoreOf = (path: string, query: string): number | null => {
  const p = path.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (q === "") return null;
  const base = p.slice(p.lastIndexOf("/") + 1);
  // A file whose own name holds the text beats one whose folders do, a prefix beats a substring.
  if (base.startsWith(q)) return 0;
  if (base.includes(q)) return 1;
  if (p.includes(q)) return 2;
  let at = 0;
  for (const ch of q) {
    const next = p.indexOf(ch, at);
    if (next < 0) return null;
    at = next + 1;
  }
  return 3;
};

/** The project files that match `query`, best first (then shorter, then by path), at most `max`. */
export const matchFiles = (paths: readonly string[], query: string, max = FILE_MATCHES_MAX): readonly string[] => {
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of paths) {
    const score = scoreOf(path, query);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, max).map((s) => s.path);
};

/** A host (`localhost`, `example.com`, `10.0.0.2`) with an optional port and path. */
const BARE_HOST = /^(localhost|(\d{1,3}\.){3}\d{1,3}|([a-z0-9-]+\.)+[a-z]{2,})(:\d{1,5})?([/?#]\S*)?$/i;

/**
 * The URL `text` is, as the Browser should load it, or null when it is not one. A scheme other than
 * http(s) is refused; a bare host gets `http://` for a local address, else `https://`.
 */
export const urlOf = (text: string): string | null => {
  const t = text.trim();
  if (t === "" || /\s/.test(t)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    try {
      const u = new URL(t);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }
  if (!BARE_HOST.test(t)) return null;
  const local = /^(localhost|127\.|10\.|192\.168\.)/i.test(t);
  try {
    return new URL(`${local ? "http" : "https"}://${t}`).href;
  } catch {
    return null;
  }
};

/**
 * Whether `text` can only be a URL (a scheme, `localhost`, an IP address): then the page offers it
 * first. A bare name like `readme.md` could be a file as well as a host, so files come first.
 */
export const isExplicitUrl = (text: string): boolean =>
  urlOf(text) !== null && /^([a-z][a-z0-9+.-]*:\/\/|localhost\b|(\d{1,3}\.){3}\d{1,3})/i.test(text.trim());
