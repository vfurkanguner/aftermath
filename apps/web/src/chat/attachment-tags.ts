/*
 * Attachment tags: `[Image #1]`, `[File #2]`. The owner refers to what they attached by its tag in
 * the message text. A draft numbers its attachments in the order they were added, never reusing a
 * number while the draft lives, so a tag the owner already typed keeps meaning the same file after
 * another one is removed. On send the tags are compacted to the attachments' order (`compactTags`):
 * the agent receives the attachments in that order, and a sent message's tags are then derived from
 * its text and its attachment list alone, so nothing new is persisted.
 */

/** Images are named as such; anything else (a video, a file the server refuses) is a "File". */
export type TagLabel = "Image" | "File";

export const tagLabelOf = (kind: "image" | "video" | null): TagLabel => (kind === "image" ? "Image" : "File");

export const formatTag = (label: TagLabel, n: number): string => `[${label} #${n}]`;

/** Every tag in a text; `g` so it is only ever used through `matchAll`/`replace`, never `test`. */
const TAG_PATTERN = /\[(Image|File) #([1-9]\d{0,2})\]/g;

/**
 * The text with every occurrence of `tag` taken out, with one adjoining space so removing a chip
 * leaves no double space behind (the space after the tag, which attaching inserted, else the one
 * before it).
 */
export const removeTag = (text: string, tag: string): string => {
  let out = text;
  for (let at = out.indexOf(tag); at !== -1; at = out.indexOf(tag, at)) {
    const after = at + tag.length;
    if (out[after] === " ") out = out.slice(0, at) + out.slice(after + 1);
    else if (at > 0 && out[at - 1] === " ") {
      out = out.slice(0, at - 1) + out.slice(after);
      at -= 1;
    } else out = out.slice(0, at) + out.slice(after);
  }
  return out;
};

/**
 * Renumbers a draft's tags to the attachments' order, in one pass so `#2 → #1` and `#1 → …` never
 * chain. `order` is the tray's tags in tray order; a tag in the text that names no attachment (one
 * the owner typed by hand) is left as written.
 */
export const compactTags = (
  text: string,
  order: ReadonlyArray<{ readonly label: TagLabel; readonly tag: string }>,
): { text: string; tags: string[] } => {
  const tags = order.map((o, i) => formatTag(o.label, i + 1));
  const renamed = new Map(order.map((o, i) => [o.tag, tags[i] as string]));
  return { text: text.replace(TAG_PATTERN, (tag) => renamed.get(tag) ?? tag), tags };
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

/** Nothing but tags and white space: what attaching during a send leaves in an emptied input. */
export const onlyTags = (text: string): boolean => text.replace(TAG_PATTERN, "").trim() === "";

/** The label of tag `#n` in a text, if the text has one (a restored first message's tags). */
export const labelOfTagNumber = (text: string, n: number): TagLabel | null => {
  for (const m of text.matchAll(TAG_PATTERN)) if (Number(m[2]) === n) return m[1] as TagLabel;
  return null;
};
