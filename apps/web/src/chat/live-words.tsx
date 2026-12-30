import "./steps.css";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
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

const lettersOf = (text: string) => [...text].map((c, i) => (
  <span key={i} className="am-letter" style={{ animationDelay: `${Math.min(i, LETTERS) * LETTER_MS}ms` }}>
    {c}
  </span>
));

export function LiveWords({ label, still = false }: { label: string; /** Nothing is at work: no light runs over it. */ still?: boolean }) {
  const [shown, setShown] = useState(label);
  const [was, setWas] = useState<string | null>(null);
  if (shown !== label) {
    setWas(shown);
    setShown(label);
  }
  useEffect(() => {
    if (was === null) return;
    const timer = setTimeout(() => setWas(null), LANDED_MS);
    return () => clearTimeout(timer);
  }, [was, label]);
  const moving = was !== null;
  return (
    <span className="relative flex min-w-0">
      {/* Said once and whole: the letters are for the eye. */}
      {moving ? <span className="sr-only">{label}</span> : null}
      <span key={moving ? label : "still"} aria-hidden={moving || undefined} data-was={was ?? undefined} data-slot="step-label" className={cn("am-words min-w-0 truncate", !moving && !still && "am-shimmer")}>
        {moving ? lettersOf(label) : label}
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
