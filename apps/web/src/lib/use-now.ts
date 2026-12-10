import { useEffect, useState } from "react";

/** How often relative times ("2 min ago", "in 5 min") are read again. */
export const NOW_TICK_MS = 30_000;

/**
 * The current time, re-read every `NOW_TICK_MS` while `ticking`: relative times stay true while a
 * view sits idle.
 */
export const useNow = (ticking = true): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
};
