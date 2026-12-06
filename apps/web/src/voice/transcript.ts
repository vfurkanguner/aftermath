/*
 * Spacing between pieces of dictated text, for every language the recogniser speaks: one space
 * between words, except in scripts written without spaces (Chinese, Japanese, Thai, Lao, Khmer,
 * Myanmar, Tibetan). The helper joins its segments the same way (SpeechPlan.swift joinTranscript).
 */

/** Letters and punctuation of the scripts that don't put spaces between words. */
const UNSPACED =
  /[฀-໿ༀ-࿿က-႟ក-៿⺀-⿿　-〿぀-ヿ㄀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯\u{20000}-\u{3FFFF}]/u;

/** Whether `char` (one code point, or "") belongs to a script written without spaces. */
export const isUnspaced = (char: string): boolean => char !== "" && UNSPACED.test(char);

const lastChar = (text: string): string => Array.from(text).at(-1) ?? "";
const firstChar = (text: string): string => Array.from(text)[0] ?? "";

/** The separator between two trimmed, non-empty pieces of one transcript. */
export const transcriptSeparator = (head: string, tail: string): string =>
  isUnspaced(lastChar(head)) || isUnspaced(firstChar(tail)) ? "" : " ";

/** Joins settled and live text: one space, none where either side is in an unspaced script. */
export const joinTranscript = (head: string, tail: string): string => {
  const a = head.trim();
  const b = tail.trim();
  return a === "" ? b : b === "" ? a : `${a}${transcriptSeparator(a, b)}${b}`;
};

/**
 * Whether dictated `text` going in right after `before` (the composer's text up to the caret)
 * needs a space first: not after whitespace or at the start, and not between two characters of an
 * unspaced script (Japanese after Japanese).
 */
export const needsSpaceBefore = (before: string, text: string): boolean => {
  const prev = lastChar(before);
  if (prev === "" || /\s/u.test(prev)) return false;
  return !(isUnspaced(prev) && isUnspaced(firstChar(text)));
};
