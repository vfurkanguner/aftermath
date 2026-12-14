import { useEffect, useRef } from "react";

/**
 * UI 7: the board's settings open from the toolbar's `…` menu. A dialog cannot live inside that
 * menu (the menu unmounts as it closes), so each settings component stays mounted in the toolbar
 * and the menu bumps its `signal`: each new value opens it. The components draw no button of
 * their own.
 */
export type OpenSignal = number;
export function useOpenSignal(signal: OpenSignal, open: () => void): void {
  const seen = useRef(signal);
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    if (signal === seen.current) return;
    seen.current = signal;
    latest.current();
  }, [signal]);
}
