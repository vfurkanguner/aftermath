import type { SearchHit } from "@aftermath/contracts";
import { fileIconOf } from "@/scm/file-icon";

/*
 * What `@` puts into a message. The agent reads plain words (a path in backticks, "the thread
 * “…”"); the owner sees a chip with an icon and a name. A textarea holds only text, so in the
 * composer a chip is a run of characters of its own (a token) that `MentionBook` turns back into
 * the agent's words when the message leaves.
 */

export type Mention =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "thread"; readonly title: string; readonly threadId?: string }
  | { readonly kind: "card"; readonly title: string; readonly key?: string; readonly projectId?: string; readonly cardId?: string }
  /** A note goes along as a text file: `tag` is that attachment's (`[File #1]`). */
  | { readonly kind: "note"; readonly title: string; readonly tag: string };

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const mentionName = (m: Mention): string => (m.kind === "file" ? fileName(m.path) : m.kind === "card" ? (m.key ?? m.title) : m.title);

/** What the agent reads: a path it can open, or the name it can look up with its own tools. */
export const mentionText = (m: Mention): string => {
  switch (m.kind) {
    case "file":
      return `\`${m.path}\``;
    case "thread":
      return `the thread “${m.title}”`;
    case "card":
      return m.key === undefined ? `the card “${m.title}”` : `the card ${m.key} “${m.title}”`;
    case "note":
      return m.tag;
  }
};

/** What a hit of the `@` menu's search names (`key`: a card's, when the board knows it). */
export const mentionOfHit = (hit: SearchHit, key?: string): Mention => {
  if (hit.kind === "file") return { kind: "file", path: hit.path ?? hit.title };
  if (hit.kind === "card") return { kind: "card", title: hit.title, projectId: hit.projectId, cardId: hit.id, ...(key === undefined ? {} : { key }) };
  return { kind: "thread", title: hit.title, ...(hit.threadId === null ? {} : { threadId: hit.threadId }) };
};

export type MentionSegment = { readonly text: string; readonly mention: Mention | null };

const WRITTEN = /(?<!`)`([^`\n]+)`(?!`)|\bthe (?:thread “([^”\n]+)”|card (?:([A-Z][A-Z0-9]*-\d+) )?“([^”\n]+)”)/g;

/** A path rather than a piece of code: its ending is a file type the app has an icon for. */
const isPath = (code: string): boolean => /^[^\s"'()=;{}<>|*$]+$/.test(code) && !/^[a-z]+:\/\//i.test(code) && fileIconOf(code) !== fileIconOf("");

/** A sent message cut into plain runs and the mentions written in it. */
export const splitMentions = (text: string): MentionSegment[] => {
  const out: MentionSegment[] = [];
  let from = 0;
  for (const m of text.matchAll(WRITTEN)) {
    const [whole, path, thread, key, card] = m;
    if (path !== undefined && !isPath(path)) continue;
    const mention: Mention = path !== undefined ? { kind: "file", path } : thread !== undefined ? { kind: "thread", title: thread } : { kind: "card", title: card!, ...(key === undefined ? {} : { key }) };
    if (m.index > from) out.push({ text: text.slice(from, m.index), mention: null });
    out.push({ text: whole, mention });
    from = m.index + whole.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), mention: null });
  return out;
};

/* A token's ends, and what tells two of the same name apart. None of them has a width. */
const START = "\u2063";
const END = "\u2064";
const TWIN = "\u2062";
const JOIN = "\u2060";
/** Room for the icon (an edge, an em and a third), and an edge after the name; joined, so no line breaks there. */
const ICON_ROOM = `\u2009${JOIN}\u2003${JOIN}\u2004${JOIN}`;
const TAIL_ROOM = `${JOIN}\u2009`;
const MAX_NAME = 40;
const TOKEN = /\u2063[^\u2063\u2064]*\u2064/g;

const tokenOf = (name: string): string => {
  const chars = [...name.replace(/[\u2060-\u2064]/g, "")];
  const short = chars.length > MAX_NAME ? `${chars.slice(0, MAX_NAME - 1).join("").trimEnd()}…` : chars.join("");
  // One unbroken run: spaces that do not break, and a joiner after what a line could break behind.
  return `${START}${ICON_ROOM}${short.replace(/\s/g, "\u00a0").replace(/[^\p{L}\p{N}\u00a0]/gu, `$&${JOIN}`)}${TAIL_ROOM}${END}`;
};

/** The name a token shows: all that is left of one another composer made. */
const nameIn = (token: string): string => token.replace(/[\u2060-\u2064\u2003\u2004\u2009]/g, "").replace(/\u00a0/g, " ");

export interface TokenRange {
  readonly start: number;
  readonly end: number;
  readonly token: string;
}

export const tokenRanges = (text: string): TokenRange[] => [...text.matchAll(TOKEN)].map((m) => ({ start: m.index, end: m.index + m[0].length, token: m[0] }));

/** The mentions of one composer, by the token that stands for each in its text. */
export class MentionBook {
  readonly #of = new Map<string, Mention>();

  get(token: string): Mention | undefined {
    return this.#of.get(token);
  }

  /** The token for `m`: the same one for the same mention, another for one that only shares its name. */
  put(m: Mention): string {
    let token = tokenOf(mentionName(m));
    for (let known = this.#of.get(token); known !== undefined && mentionText(known) !== mentionText(m); known = this.#of.get(token)) token = `${START}${TWIN}${token.slice(1)}`;
    this.#of.set(token, m);
    return token;
  }

  /** The composer's text as the agent reads it. */
  expand(text: string): string {
    return text.replace(TOKEN, (t) => {
      const m = this.#of.get(t);
      return m === undefined ? nameIn(t) : mentionText(m);
    });
  }

  /** The agent's words back as tokens: a recalled, returned or taken-back message. */
  collapse(text: string): string {
    return splitMentions(text)
      .map((s) => (s.mention === null ? s.text : this.put(s.mention)))
      .join("");
  }

  /** An attachment got another number: the notes that name it follow. */
  retag(from: string, to: string): void {
    for (const [token, m] of this.#of) if (m.kind === "note" && m.tag === from) this.#of.set(token, { ...m, tag: to });
  }

  /** The tokens of an attachment's notes. */
  tokensOfTag(tag: string): string[] {
    return [...this.#of].flatMap(([token, m]) => (m.kind === "note" && m.tag === tag ? [token] : []));
  }
}

export interface Selection {
  readonly start: number;
  readonly end: number;
}

/** The caret never stands inside a token: each end goes on the way it was moving, else to the nearer side. */
export const outsideTokens = (text: string, at: Selection, was: Selection | null): Selection => {
  const ranges = tokenRanges(text);
  if (ranges.length === 0) return at;
  const settle = (pos: number, before: number | undefined): number => {
    const t = ranges.find((r) => pos > r.start && pos < r.end);
    if (t === undefined) return pos;
    if (before === t.start) return t.end;
    if (before === t.end) return t.start;
    return pos - t.start < t.end - pos ? t.start : t.end;
  };
  const start = settle(at.start, was?.start);
  return at.start === at.end ? { start, end: start } : { start, end: settle(at.end, was?.end) };
};

/** What a key like ⌥⌫ left of a token goes too. */
export const dropBroken = (text: string, caret: number): { readonly text: string; readonly caret: number } => {
  if (!/[\u2063\u2064]/.test(text.replace(TOKEN, ""))) return { text, caret };
  const whole = tokenRanges(text);
  const loose = (mark: string, from: number, step: 1 | -1): number => {
    for (let i = from; i >= 0 && i < text.length; i += step) if (text[i] === mark && !whole.some((r) => i >= r.start && i < r.end)) return i;
    return -1;
  };
  const head = loose(START, caret - 1, -1);
  const tail = loose(END, caret, 1);
  const from = head === -1 ? caret : head;
  const to = tail === -1 ? caret : tail + 1;
  return { text: text.slice(0, from) + text.slice(to), caret: from };
};
