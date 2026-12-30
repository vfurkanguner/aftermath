import "./steps.css";
import { useEffect, useRef, useState } from "react";
import { spentTime } from "./steps";

/*
 * The words and the clock of something going on now. New words come in letter by letter as the old
 * ones leave, and a second that turns rolls in. At rest both are plain text.
 */

/** A letter comes this long after the one before it; past the last staggered one they come together. */
const LETTER_MS = 14;
const LETTERS = 28;
/** Letter by letter until the last one has landed. */
const LANDED_MS = LETTER_MS * LETTERS + 300;

const lettersOf = (text: string, from: number) => [...text].map((c, i) => (
  <span key={i} className="am-letter" style={{ animationDelay: `${Math.min(from + i, LETTERS) * LETTER_MS}ms` }}>
    {c}
  </span>
));

export function LiveWords({ label, detail }: { label: string; detail?: string | undefined }) {
  const now = detail === undefined || detail === "" ? label : `${label} ${detail}`;
  const [shown, setShown] = useState(now);
  const [was, setWas] = useState<string | null>(null);
  if (shown !== now) {
    setWas(shown);
    setShown(now);
  }
  useEffect(() => {
    if (was === null) return;
    const timer = setTimeout(() => setWas(null), LANDED_MS);
    return () => clearTimeout(timer);
  }, [was, now]);
  const moving = was !== null;
  return (
    <span className="relative flex min-w-0">
    {/* Said once and whole: the letters are for the eye. */}
    {moving ? <span className="sr-only">{now}</span> : null}
    <span key={moving ? now : "still"} aria-hidden={moving || undefined} data-was={was ?? undefined} className="am-words flex min-w-0 items-center gap-1.5">
      <span data-slot="step-label" className="min-w-0 truncate">
        {moving ? lettersOf(label, 0) : label}
      </span>
      {detail === undefined || detail === "" ? null : (
        <>
          {" "}
          <span data-slot="step-detail" className="ml-0.5 min-w-0 shrink-[999] truncate text-text-muted">
            {moving ? lettersOf(detail, label.length) : detail}
          </span>
        </>
      )}
    </span>
    </span>
  );
}

/** How long something has run; only the digits that changed roll in, never the first ones drawn. */
export function Elapsed({ ms }: { ms: number }) {
  const text = spentTime(ms);
  const first = useRef(text);
  const moving = first.current !== text;
  if (moving) first.current = "";
  return [...text].map((c, i) => (
    <span key={`${text.length - i}${c}`} className={moving && /\d/.test(c) ? "am-digit" : undefined} style={{ whiteSpace: "pre" }}>
      {c}
    </span>
  ));
}
