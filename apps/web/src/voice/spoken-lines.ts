/*
 * The line voice mode shows while a reply is read aloud: the sentence being read, then the next.
 * The system's speech does not say how far it is, so the place is worked out from its usual pace.
 */

/** macOS's default voice, in characters a second. */
const PACE = 15;

export const sentencesOf = (text: string): ReadonlyArray<string> =>
  (text.match(/[^.!?]+(?:[.!?]+(?=\s|$)|[.!?]+|$)/g) ?? []).reduce<string[]>((out, piece) => {
    // "v1.2" is no sentence end: a piece that does not start after a space belongs to the one before.
    if (out.length > 0 && !/^\s/.test(piece)) out[out.length - 1] += piece;
    else out.push(piece);
    return out;
  }, []).map((s) => s.trim()).filter((s) => s !== "");

export const spokenLine = (text: string, seconds: number): { readonly now: string; readonly next: string } => {
  const all = sentencesOf(text);
  let end = 0;
  const at = all.findIndex((s) => (end += s.length / PACE) > seconds);
  const i = at === -1 ? all.length - 1 : at;
  return { now: all[i] ?? text, next: all[i + 1] ?? "" };
};
