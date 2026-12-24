import { useSyncExternalStore } from "react";

/*
 * "Reply to this": the words the owner picked in a reply, held above the composer until the next
 * message takes them along. They travel as a Markdown quote ahead of the message, so any agent
 * reads what it answers, and the sent message draws them as a quote again.
 */

/** A quote longer than this is cut: it points at a place, it does not carry it. */
const QUOTE_MAX = 2_000;

const quotes = new Map<string, string>();
const listeners = new Set<() => void>();

export const setQuote = (threadId: string, text: string | null): void => {
  const clean = text?.trim() ?? "";
  if (clean === "") quotes.delete(threadId);
  else quotes.set(threadId, clean.length > QUOTE_MAX ? `${clean.slice(0, QUOTE_MAX - 1)}…` : clean);
  for (const l of listeners) l();
};

export const getQuote = (threadId: string): string | null => quotes.get(threadId) ?? null;

export const useQuote = (threadId: string | null): string | null =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => (threadId === null ? null : getQuote(threadId)),
  );

export const withQuote = (quote: string, text: string): string =>
  `${quote
    .split(/\n+/)
    .map((line) => `> ${line}`)
    .join("\n")}\n\n${text}`;

/** A sent message's leading quote and the words after it. */
export const splitQuote = (text: string): { readonly quote: string | null; readonly text: string } => {
  const m = /^((?:> .*\n)+)\n([\s\S]+)$/.exec(text);
  return m === null ? { quote: null, text } : { quote: m[1]!.replace(/^> /gm, "").trim(), text: m[2]! };
};
