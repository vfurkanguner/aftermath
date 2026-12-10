/*
 * Attachment tags: `[Image #1]`, `[File #2]`. The owner refers to what they attached by its tag in
 * the message text. A draft numbers its attachments in the order they were added, never reusing a
 * number while the draft lives, so a tag the owner already typed keeps meaning the same file after
 * another one is removed. On send the tags are compacted to the attachments' order (`compactTags`):
 * the agent receives the attachments in that order, and a sent message's tags are then derived from
 * its text and its attachment list alone, so nothing new is persisted.
 */

/** Images are named as such; anything else (a video, a PDF, any other file, one the server refuses) is a "File". */
export type TagLabel = "Image" | "File";

export const tagLabelOf = (kind: string | null): TagLabel => (kind === "image" ? "Image" : "File");

/** What a tag chip is coloured by: an image tag or any other file's. */
export type TagKind = "image" | "file";

const KIND_OF_LABEL: Readonly<Record<TagLabel, TagKind>> = { Image: "image", File: "file" };

/** Read from the tag's label through `TAG_PATTERN`, so renaming a label cannot silently turn a kind into "file". */
export const tagKindOf = (tag: string): TagKind => {
  const label = new RegExp(`^${TAG_PATTERN.source}$`).exec(tag)?.[1];
  return label === undefined ? "file" : KIND_OF_LABEL[label as TagLabel];
};

export const formatTag = (label: TagLabel, n: number): string => `[${label} #${n}]`;

/** Every tag in a text; `g` so it is only ever used through `matchAll`/`replace`, never `test`. */
const TAG_PATTERN = /\[(Image|File) #([1-9]\d{0,2})\]/g;

/**
 * The text with every occurrence of `tag` taken out, with one adjoining space so removing a chip
 * leaves no double space behind (the space after the tag, which attaching inserted, else the one
 * before it). `selection` (the input's caret) moves with the text: left by what went before it,
 * onto the cut where it sat inside a removed tag.
 */
export const removeTag = (
  text: string,
  tag: string,
  selection: { readonly start: number; readonly end: number } | null = null,
): { text: string; selection: { start: number; end: number } | null } => {
  let out = text;
  let sel = selection === null ? null : { start: selection.start, end: selection.end };
  const shift = (pos: number, from: number, to: number): number =>
    pos >= to ? pos - (to - from) : pos > from ? from : pos;
  for (let at = out.indexOf(tag); at !== -1; at = out.indexOf(tag, at)) {
    const after = at + tag.length;
    const [from, to] =
      out[after] === " " ? [at, after + 1] : at > 0 && out[at - 1] === " " ? [at - 1, after] : [at, after];
    out = out.slice(0, from) + out.slice(to);
    if (sel !== null) sel = { start: shift(sel.start, from, to), end: shift(sel.end, from, to) };
    at = from;
  }
  return { text: out, selection: sel };
};

/**
 * Renumbers a draft's tags to the attachments' order, in one pass so `#2 → #1` and `#1 → …` never
 * chain. `order` is the tray's tags in tray order. A tag in the text that names no attachment (one
 * typed or pasted by hand, say copied from an earlier message) loses its brackets: left as it was,
 * the renumbering could make it name a different attachment of this message.
 */
export const compactTags = (
  text: string,
  order: ReadonlyArray<{ readonly label: TagLabel; readonly tag: string }>,
): { text: string; tags: string[] } => {
  const tags = order.map((o, i) => formatTag(o.label, i + 1));
  const renamed = new Map(order.map((o, i) => [o.tag, tags[i] as string]));
  return { text: text.replace(TAG_PATTERN, (tag) => renamed.get(tag) ?? tag.slice(1, -1)), tags };
};

/** A sent message's tags: the n-th attachment is `#n`, labelled by its kind. */
export const sentTags = (attachments: ReadonlyArray<{ readonly kind: string }>): string[] =>
  attachments.map((a, i) => formatTag(a.kind === "image" ? "Image" : "File", i + 1));

export interface TextSegment {
  readonly text: string;
  readonly tag: boolean;
}

/**
 * The text cut into plain runs and tags, a tag only where it names one of `tags` (a sent
 * message's attachments): a bracketed `[Image #9]` with no ninth attachment stays plain text.
 */
export const splitTags = (text: string, tags: ReadonlyArray<string>): TextSegment[] => {
  const known = new Set(tags);
  const out: TextSegment[] = [];
  let from = 0;
  for (const m of text.matchAll(TAG_PATTERN)) {
    if (!known.has(m[0])) continue;
    if (m.index > from) out.push({ text: text.slice(from, m.index), tag: false });
    out.push({ text: m[0], tag: true });
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push({ text: text.slice(from), tag: false });
  return out;
};

/**
 * The draft cut for the composer's tag highlight, which mirrors the textarea's text behind it. A
 * textarea gives a final newline an empty last line; a block element collapses it, so a space
 * stands in for it and the mirror's height and max scroll match the textarea's.
 */
export const mirrorSegments = (text: string, tags: ReadonlyArray<string>): TextSegment[] => {
  const out = splitTags(text, tags);
  if (text.endsWith("\n")) out.push({ text: " ", tag: false });
  return out;
};

/**
 * The text with each tag that `renames` knows swapped in one pass (so `#1→#2, #2→#3` never
 * chains); tags it doesn't know stay as written.
 */
export const renameTags = (text: string, renames: ReadonlyMap<string, string>): string =>
  text.replace(TAG_PATTERN, (tag) => renames.get(tag) ?? tag);

/** Nothing but tags and white space: what attaching during a send leaves in an emptied input. */
export const onlyTags = (text: string): boolean => text.replace(TAG_PATTERN, "").trim() === "";
