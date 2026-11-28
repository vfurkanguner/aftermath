import { SLUG_MAX, SLUG_SUFFIX_MAX } from "@aftermath/contracts";

/*
 * Card slugs: the kebab-cased ASCII title, fixed at a card's first start. The slug names the
 * branch (`aftermath/<slug>`) and the worktree folder, so it is always `CARD_SLUG_PATTERN`.
 */

/** A title with no ASCII letter or digit left. */
const EMPTY_SLUG = "card";
const COMBINING_MARKS = /\p{M}+/gu;
const NOT_SLUG_CHARS = /[^a-z0-9]+/g;
const EDGE_DASHES = /^-+|-+$/g;
/** The first collision suffix: `slug`, then `slug-2`. */
const FIRST_SUFFIX = 2;
/** `-${SLUG_SUFFIX_MAX}`: the longest suffix a candidate carries. */
const SUFFIX_MAX_LENGTH = `-${SLUG_SUFFIX_MAX}`.length;
/** No candidate is longer than this. */
const CANDIDATE_MAX = SLUG_MAX + SUFFIX_MAX_LENGTH;

const trimDashes = (s: string): string => s.replace(EDGE_DASHES, "");

/** NFKD, combining marks dropped, lowercase, runs of anything else → `-`, at most `SLUG_MAX`. */
export const slugify = (title: string): string => {
  const ascii = title.normalize("NFKD").replace(COMBINING_MARKS, "").toLowerCase();
  const slug = trimDashes(trimDashes(ascii.replace(NOT_SLUG_CHARS, "-")).slice(0, SLUG_MAX));
  return slug === "" ? EMPTY_SLUG : slug;
};

/**
 * `slug`, `slug-2` … `slug-${SLUG_SUFFIX_MAX}`. The base is cut so every candidate fits in
 * `SLUG_MAX + 3` characters.
 */
export const candidates = (slug: string): readonly string[] => {
  const base = trimDashes(slug.slice(0, CANDIDATE_MAX - SUFFIX_MAX_LENGTH)) || EMPTY_SLUG;
  const out: string[] = [base];
  for (let n = FIRST_SUFFIX; n <= SLUG_SUFFIX_MAX; n++) out.push(`${base}-${n}`);
  return out;
};
