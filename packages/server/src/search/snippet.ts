import { SNIPPET_HIT_CLOSE, SNIPPET_HIT_OPEN, type SnippetSegment } from "@aftermath/contracts";

/**
 * Splits a marked snippet (`snippet()` / `highlight()` output with `SNIPPET_HIT_OPEN` /
 * `SNIPPET_HIT_CLOSE` around each hit) into text segments. Neighbours with the same `hit` merge,
 * empty runs drop, and a dangling marker (an open with no close after it, a close with no open
 * before it, a nested open) is dropped rather than trusted. No marker survives in any segment.
 */
export const toSegments = (snippet: string): ReadonlyArray<SnippetSegment> => {
  const segments: Array<{ text: string; hit: boolean }> = [];
  const push = (text: string, hit: boolean) => {
    if (text === "") return;
    const last = segments[segments.length - 1];
    if (last !== undefined && last.hit === hit) last.text += text;
    else segments.push({ text, hit });
  };
  let hit = false;
  let run = "";
  for (let i = 0; i < snippet.length; i += 1) {
    const ch = snippet[i] as string;
    if (ch === SNIPPET_HIT_OPEN) {
      // Only an open with a close somewhere after it starts a hit.
      if (!hit && snippet.indexOf(SNIPPET_HIT_CLOSE, i + 1) !== -1) {
        push(run, false);
        run = "";
        hit = true;
      }
    } else if (ch === SNIPPET_HIT_CLOSE) {
      if (hit) {
        push(run, true);
        run = "";
        hit = false;
      }
    } else {
      run += ch;
    }
  }
  push(run, hit);
  return segments;
};

/** Plain text as one non-hit segment (none when empty). */
export const plainSegments = (text: string): ReadonlyArray<SnippetSegment> =>
  text === "" ? [] : [{ text, hit: false }];

/** True when a marked snippet holds at least one complete hit. */
export const hasHit = (snippet: string): boolean => {
  const open = snippet.indexOf(SNIPPET_HIT_OPEN);
  return open !== -1 && snippet.indexOf(SNIPPET_HIT_CLOSE, open + 1) !== -1;
};
