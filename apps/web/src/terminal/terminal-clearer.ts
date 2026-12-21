/**
 * Tiny registry for clearing a mounted xterm view without pulling `@xterm/xterm` into the boot
 * chunk (tab-actions imports this; `xterm-view.tsx` registers while mounted).
 */
const clearers = new Map<string, () => void>();

/** Registers a mounted terminal view's clearer; returns the unregister callback. */
export const registerTerminalClearer = (terminalId: string, clear: () => void): (() => void) => {
  clearers.set(terminalId, clear);
  return () => {
    if (clearers.get(terminalId) === clear) clearers.delete(terminalId);
  };
};

/** Clears a mounted terminal view's screen and scrollback; `false` when none shows `terminalId`. */
export const clearTerminalView = (terminalId: string): boolean => {
  const clear = clearers.get(terminalId);
  if (clear === undefined) return false;
  clear();
  return true;
};
