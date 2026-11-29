import type { TurnView } from "@/data/thread-view";
import { TURN_RAIL_LABEL_WORDS, TURN_RAIL_PREVIEW_MAX_CHARS } from "./constants";

/*
 * The turn rail's preview text (phase 10, spec §11.7). Run only for the tick whose preview is
 * open, never per tick or per render of the rail. A cheap pass, no markdown parser: the output is
 * plain text that the preview renders as React text (never HTML).
 */

/** Fenced code blocks (``` or ~~~), closed or still open at the end. */
const FENCED = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
/** Inline code spans. */
const INLINE_CODE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;
/** An http(s) URL; stops at whitespace, brackets, quotes and angle brackets. */
const URL_RE = /https?:\/\/[^\s<>()[\]{}"'`]+/i;
/**
 * Only this many leading characters of a reply (or prompt) are scanned: the preview keeps
 * `TURN_RAIL_PREVIEW_MAX_CHARS`, and markdown syntax and code rarely take more than this ratio.
 */
export const PREVIEW_SCAN_MAX_CHARS = TURN_RAIL_PREVIEW_MAX_CHARS * 16;
/** Punctuation that ends a sentence rather than the URL. */
const URL_TRAILING = /[.,;:!?*_~]+$/;

/** The text with every code block and code span removed (for finding a URL outside code). */
const withoutCode = (text: string): string => text.replace(FENCED, "\n").replace(INLINE_CODE, " ");

/** The first http(s) URL outside code, or null. */
export const firstUrl = (text: string): string | null => {
  const match = URL_RE.exec(withoutCode(text));
  if (match === null) return null;
  const url = match[0].replace(URL_TRAILING, "");
  return url.length > "https://".length ? url : null;
};

/** Markdown syntax dropped, whitespace folded; code blocks dropped, code spans keep their text. */
export const plainText = (markdown: string): string =>
  markdown
    .replace(FENCED, "\n")
    .replace(INLINE_CODE, (_all, _ticks: string, body: string) => body)
    .replace(/<[^>\n]*>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\^[^\]]*\]:?/g, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?(\[![a-z]+\])?/gim, "")
    .replace(/^[ \t]*([-*+]|\d+[.)])[ \t]+(\[[ xX]\][ \t]+)?/gm, "")
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, "")
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])[*_](?=\S)([^*_\n]*?\S)[*_](?![\w*])/g, "$1$2")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Cut to `max` code points. */
const cut = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join("");
};

/** The first `TURN_RAIL_LABEL_WORDS` words of the prompt, for the tick's accessible name. */
export const promptWords = (prompt: string): string => {
  const words = prompt.slice(0, PREVIEW_SCAN_MAX_CHARS).trim().split(/\s+/).filter((word) => word.length > 0);
  const head = words.slice(0, TURN_RAIL_LABEL_WORDS).join(" ");
  return words.length > TURN_RAIL_LABEL_WORDS ? `${head}…` : head;
};

/** The reply's text parts joined (tool rows, reasoning and notices are not the reply). */
const replyText = (turn: TurnView): string => {
  let text = "";
  for (const part of turn.parts) {
    if (part.kind !== "text") continue;
    text += `${part.text}\n\n`;
    if (text.length >= PREVIEW_SCAN_MAX_CHARS) break;
  }
  return text;
};

/** An ATX heading on the first line: its text, and the line's end. */
const LEADING_HEADING = /^[ \t]{0,3}#{1,6}[ \t]+([^\n]*?)[ \t]*#*[ \t]*(?:\n|$)/;

/** A leading heading split off, so the preview shows it on its own line above the body. */
const splitHeading = (markdown: string): { title: string | null; body: string } => {
  const lead = markdown.replace(/^\s+/, "");
  const match = LEADING_HEADING.exec(lead);
  if (match === null) return { title: null, body: markdown };
  const title = plainText(match[1] ?? "");
  return title.length === 0 ? { title: null, body: markdown } : { title: cut(title, TURN_RAIL_PREVIEW_MAX_CHARS), body: lead.slice(match[0].length) };
};

/**
 * The preview of one turn: the first URL outside code in the reply (else in the prompt), the
 * reply's leading heading as the title (m07: never run into the body), the rest of the reply as
 * plain text (the prompt while there is no reply yet) cut to `TURN_RAIL_PREVIEW_MAX_CHARS`, and
 * the prompt's first words.
 */
export const turnPreview = (
  turn: TurnView,
): { url: string | null; title: string | null; text: string; label: string } => {
  const reply = replyText(turn).slice(0, PREVIEW_SCAN_MAX_CHARS);
  const prompt = turn.userText.slice(0, PREVIEW_SCAN_MAX_CHARS);
  const url = firstUrl(reply) ?? firstUrl(prompt);
  const fromReply = plainText(reply).length > 0;
  const { title, body } = splitHeading(fromReply ? reply : prompt);
  return { url, title, text: cut(plainText(body), TURN_RAIL_PREVIEW_MAX_CHARS), label: promptWords(prompt) };
};
