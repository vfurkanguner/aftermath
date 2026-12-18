/*
 * The combobox's filter: a forgiving match of what was typed against an option's label (and its
 * keywords), with the label's matched ranges for highlighting. Pure, so it is unit-tested alone.
 *
 * Ranking, best first: the label starts with the query; a word of the label starts with it; the
 * label contains it; the query's letters appear in order in the label (fuzzy, closer runs and
 * word starts rank higher); a keyword matches. Several words in the query must each match.
 */

/** A half-open `[start, end)` range of the label to highlight. */
export type MatchRange = readonly [number, number];

export type MatchResult = { readonly score: number; readonly ranges: ReadonlyArray<MatchRange> };

const isWordStart = (text: string, i: number): boolean => {
  if (i === 0) return true;
  const prev = text[i - 1] ?? "";
  const cur = text[i] ?? "";
  // After a separator, or a lower-to-upper change ("gitPage": P).
  return /[\s\-_/.:@#(]/u.test(prev) || (prev === prev.toLowerCase() && cur !== cur.toLowerCase());
};

/** One query word against one text: substring first, then in-order letters. */
function matchWord(word: string, text: string): MatchResult | null {
  if (word === "") return { score: 0, ranges: [] };
  const lower = text.toLowerCase();
  const at = lower.indexOf(word);
  if (at !== -1) {
    // Prefer a match at a word start, anywhere, over one in the middle of a word.
    let start = at;
    for (let i = at; i !== -1; i = lower.indexOf(word, i + 1)) {
      if (isWordStart(text, i)) {
        start = i;
        break;
      }
    }
    const score = start === 0 ? 1000 : isWordStart(text, start) ? 800 - start : 600 - start;
    return { score, ranges: [[start, start + word.length]] };
  }
  // Fuzzy: each letter in order; consecutive letters and word starts score higher.
  const ranges: Array<[number, number]> = [];
  let score = 300;
  let from = 0;
  let last = -2;
  for (const ch of word) {
    const i = lower.indexOf(ch, from);
    if (i === -1) return null;
    if (i === last + 1 && ranges.length > 0) {
      const r = ranges[ranges.length - 1]!;
      r[1] = i + 1;
      score += 6;
    } else {
      ranges.push([i, i + 1]);
      score -= Math.min(20, i - from);
    }
    if (isWordStart(text, i)) score += 8;
    last = i;
    from = i + 1;
  }
  return { score: Math.max(1, score - ranges.length * 4), ranges };
}

/** Merges overlapping or touching ranges, sorted. */
const mergeRanges = (ranges: ReadonlyArray<MatchRange>): ReadonlyArray<MatchRange> => {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    const prev = out[out.length - 1];
    if (prev !== undefined && s <= prev[1]) prev[1] = Math.max(prev[1], e);
    else out.push([s, e]);
  }
  return out;
};

/**
 * Matches `query` against a label and its keywords. `null`: no match. An empty query matches
 * everything with score 0 and nothing highlighted.
 */
export function matchOption(query: string, label: string, keywords: ReadonlyArray<string> = []): MatchResult | null {
  const words = query.trim().toLowerCase().split(/\s+/u).filter((w) => w !== "");
  if (words.length === 0) return { score: 0, ranges: [] };
  const whole = words.join(" ");
  // The whole query as typed first (a name with spaces), then word by word.
  const direct = matchWord(whole, label);
  if (direct !== null && direct.score >= 600) return direct;
  let score = 0;
  const ranges: MatchRange[] = [];
  for (const w of words) {
    const inLabel = matchWord(w, label);
    if (inLabel !== null) {
      score += inLabel.score;
      ranges.push(...inLabel.ranges);
      continue;
    }
    // A keyword (an id, a path, an email) matches without highlighting the label.
    const inKeyword = keywords
      .map((k) => matchWord(w, k))
      .filter((m): m is MatchResult => m !== null)
      .reduce<number | null>((best, m) => (best === null || m.score > best ? m.score : best), null);
    if (inKeyword === null) return null;
    score += Math.min(150, inKeyword / 4);
  }
  const combined = { score: Math.round(score / words.length), ranges: mergeRanges(ranges) };
  return direct !== null && direct.score > combined.score ? direct : combined;
}

/** Splits a label into plain and matched pieces, for rendering with `<mark>`. */
export function splitByRanges(label: string, ranges: ReadonlyArray<MatchRange>): ReadonlyArray<{ text: string; hit: boolean }> {
  const out: Array<{ text: string; hit: boolean }> = [];
  let at = 0;
  for (const [s, e] of mergeRanges(ranges)) {
    if (s > at) out.push({ text: label.slice(at, s), hit: false });
    if (e > s) out.push({ text: label.slice(s, e), hit: true });
    at = e;
  }
  if (at < label.length) out.push({ text: label.slice(at), hit: false });
  return out;
}

/** Options filtered by the query and ranked best first; ties keep their given order. */
export function filterOptions<T extends { label: string; keywords?: ReadonlyArray<string> | undefined }>(
  options: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<{ option: T; match: MatchResult }> {
  const scored = options
    .map((option, index) => ({ option, index, match: matchOption(query, option.label, option.keywords ?? []) }))
    .filter((x): x is { option: T; index: number; match: MatchResult } => x.match !== null);
  if (query.trim() !== "") scored.sort((a, b) => b.match.score - a.match.score || a.index - b.index);
  return scored.map(({ option, match }) => ({ option, match }));
}

/** A multiple combobox's next values after a pick: the value is added, or removed if it was there. */
export const toggleValue = (values: ReadonlyArray<string>, value: string): string[] =>
  values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
