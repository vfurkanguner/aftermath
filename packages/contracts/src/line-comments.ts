import { pagePicksOf } from "./page-picks.js";
import { parsePatch, type RenderedSide } from "./scm-patch.js";

/*
 * Comments on changed lines: written under lines of a diff, sent to the thread together as one
 * message of plain words (any agent, and a phone, reads it as it is), and read back from it to be
 * drawn as comments again. The agent answers each one with `comment_answer`, by its number in that
 * message; like the panel's tools, the answer is read from the call's result. Browser-safe.
 */

/** Which file text a line number counts in: before the change, or after it. */
export type CommentSide = "old" | "new";

export interface LineComment {
  readonly path: string;
  readonly side: CommentSide;
  /** The lines it is on, both included. */
  readonly start: number;
  readonly end: number;
  /** Those lines as they were (at most `COMMENT_CODE_LINES`): what finds them again once lines moved. */
  readonly code: string;
  readonly text: string;
}

export const LINE_COMMENT_MAX = 4_000;
export const COMMENT_CODE_LINES = 20;

const INDENT = "   ";
const HEAD = /^(\d{1,3}) comments? on the changes:\n\n/;
const ITEM = /^(\d{1,3})\. (.+), lines? (\d{1,7})(?: to (\d{1,7}))?( before the change)?$/;

export const commentsWord = (n: number): string => `${n} comment${n === 1 ? "" : "s"}`;
const linesWord = (c: Pick<LineComment, "start" | "end">): string => (c.start === c.end ? `line ${c.start}` : `lines ${c.start} to ${c.end}`);

/** The message: the comments, numbered, then the owner's own words. */
export const lineCommentsText = (comments: ReadonlyArray<LineComment>, text: string): string => {
  const items = comments.map((c, i) => {
    const code = c.code.split("\n").map((l) => `${INDENT}> ${l}`);
    const said = c.text.trim().split("\n").map((l) => INDENT + l);
    return [`${i + 1}. ${c.path.replace(/[\r\n]+/g, " ")}, ${linesWord(c)}${c.side === "old" ? " before the change" : ""}`, ...code, ...said].join("\n");
  });
  return `${commentsWord(comments.length)} on the changes:\n\n${[...items, ...(text === "" ? [] : [text])].join("\n\n")}`;
};

/** A message's comments and the words after them; null: it carries none. */
export const lineCommentsOf = (message: string): { readonly comments: ReadonlyArray<LineComment>; readonly text: string } | null => {
  // Something selected on a page may come before them.
  const own = pagePicksOf(message)?.text ?? message;
  const head = HEAD.exec(own);
  if (head === null) return null;
  const count = Number(head[1]);
  const lines = own.slice(head[0].length).split("\n");
  const comments: LineComment[] = [];
  let i = 0;
  for (; comments.length < count; ) {
    const item = ITEM.exec(lines[i] ?? "");
    if (item === null || Number(item[1]) !== comments.length + 1) return null;
    const code: string[] = [];
    const said: string[] = [];
    for (i += 1; lines[i]?.startsWith(INDENT); i += 1) {
      const line = lines[i]!.slice(INDENT.length);
      // The code comes first: a quote mark in the owner's words is theirs.
      if (said.length === 0 && line.startsWith("> ")) code.push(line.slice(2));
      else said.push(line);
    }
    const start = Number(item[3]);
    comments.push({ path: item[2]!, side: item[5] === undefined ? "new" : "old", start, end: item[4] === undefined ? start : Number(item[4]), code: code.join("\n"), text: said.join("\n") });
    if (lines[i] === "") i += 1;
  }
  return count === 0 ? null : { comments, text: lines.slice(i).join("\n") };
};

/** The lines of a diff between two ends of a selection, as a comment's place; null when they are not in it. */
export const commentPlace = (
  patch: string,
  a: { readonly line: number; readonly side: RenderedSide },
  b: { readonly line: number; readonly side: RenderedSide },
): Pick<LineComment, "side" | "start" | "end" | "code"> | null => {
  const rows = parsePatch(patch)?.hunks.flatMap((h) => h.lines) ?? [];
  const at = (p: typeof a): number => rows.findIndex((r) => (p.side === "deletions" ? r.old : r.new) === p.line);
  const [from, to] = [at(a), at(b)].sort((x, y) => x - y) as [number, number];
  if (from === -1) return null;
  const picked = rows.slice(from, to + 1);
  // Lines that are still there say more than removed ones; only removed lines are named by the old text.
  // One context line of the old side is the same line in the new one.
  const side: CommentSide = picked.some((r) => r.new !== null) ? "new" : "old";
  const own = picked.filter((r) => r[side] !== null);
  return { side, start: own[0]![side]!, end: own.at(-1)![side]!, code: own.slice(0, COMMENT_CODE_LINES).map((r) => r.text).join("\n") };
};

/**
 * Where a comment's lines are in the diff now: under which line it shows, and whether its lines
 * changed since it was written. The same lines are found again wherever they moved to, the nearest
 * first; lines that are gone leave the comment where they were. Null: the diff shows none of that side.
 */
export const commentAnchor = (patch: string, c: LineComment): { readonly line: number; readonly changed: boolean } | null => {
  const rows = (parsePatch(patch)?.hunks.flatMap((h) => h.lines) ?? []).flatMap((r) => {
    const n = r[c.side];
    return n === null ? [] : [{ n, text: r.text }];
  });
  if (rows.length === 0) return null;
  const code = c.code.split("\n");
  let found: number | null = null;
  rows.forEach((row, i) => {
    if (!code.every((text, k) => rows[i + k]?.text === text && rows[i + k]?.n === row.n + k)) return;
    if (found === null || Math.abs(row.n - c.start) < Math.abs(found - c.start)) found = row.n;
  });
  if (found !== null) {
    const end = found + (c.end - c.start);
    return { line: rows.some((r) => r.n === end) ? end : found + code.length - 1, changed: false };
  }
  const near = rows.reduce((best, r) => (Math.abs(r.n - c.end) < Math.abs(best.n - c.end) ? r : best));
  return { line: near.n, changed: true };
};

export const COMMENTS_SERVER_NAME = "aftermath-comments";
export const COMMENT_ANSWER_TOOL = "comment_answer";
export const COMMENT_STATES = ["working", "done", "question"] as const;

export interface CommentAnswer {
  /** The comment's number in the message, from 1. */
  readonly n: number;
  readonly state: (typeof COMMENT_STATES)[number];
  /** What was done, or what is asked; empty while it is worked on. */
  readonly text: string;
  /** Short answers to a question, to pick from. */
  readonly choices: ReadonlyArray<string>;
}

export const commentAnswerMarker = (a: CommentAnswer): string => `[comment-answer:${encodeURIComponent(JSON.stringify(a))}]`;

/** The answer a finished call gave, or null. A marker inside another tool's words never counts. */
export const commentAnswerOf = (name: string, output: string | null, isError: boolean): CommentAnswer | null => {
  if (output === null || isError) return null;
  if (name.startsWith("mcp__") && !name.startsWith(`mcp__${COMMENTS_SERVER_NAME}__`)) return null;
  // `"`: an agent that passes a result on as its MCP JSON.
  const m = /^\s*(?:[[{][^[]{0,60}(?:\[\{[^[]{0,60})?")?\[comment-answer:([^\]\s]{1,8000})\]/.exec(output);
  if (m === null) return null;
  try {
    const raw = JSON.parse(decodeURIComponent(m[1]!)) as Partial<Record<keyof CommentAnswer, unknown>>;
    const state = COMMENT_STATES.find((s) => s === raw.state);
    if (!Number.isInteger(raw.n) || state === undefined || typeof raw.text !== "string" || !Array.isArray(raw.choices)) return null;
    return { n: raw.n as number, state, text: raw.text, choices: raw.choices.filter((c): c is string => typeof c === "string") };
  } catch {
    return null;
  }
};

/** What the agent is told with a message that carries comments. */
export const withCommentGuidance = (message: string): string => {
  const read = lineCommentsOf(message);
  return read === null
    ? message
    : `${message}\n\n(The numbered comments are on lines of the diff the owner has open. Work through them in order. Call ${COMMENT_ANSWER_TOOL} with state "working" when you start one, then "done" with what you did in a few words, or "question" when only the owner can decide. They read each answer under its line, so keep your final reply to a sentence or two.)`;
};
