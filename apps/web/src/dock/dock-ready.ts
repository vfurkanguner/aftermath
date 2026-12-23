/*
 * AFT-657: whether the dock shows its saved layout yet. Something that opens a panel as the window
 * opens (a menu bar item, a notification click with the window closed) waits here: opened before
 * the restore, the panel would be replaced by it. Imports nothing.
 */

let ready = false;
let waiting: (() => void)[] = [];

export const setDockReady = (next: boolean): void => {
  ready = next;
  if (!ready) return;
  const runs = waiting;
  waiting = [];
  for (const run of runs) run();
};

/** Runs `run` now, or once the dock is ready. */
export const whenDockReady = (run: () => void): void => {
  if (ready) run();
  else waiting.push(run);
};
