import { powerSaveBlocker } from "electron";

/*
 * Keeping the Mac from idle-sleeping while agents work. The server decides when (Settings ›
 * Power: always, while working, or off) and says so with `keep-awake`; this holds at most one
 * `prevent-app-suspension` blocker. The display may still sleep, and a closed lid on battery still
 * sleeps (macOS does not let an app stop that). The blocker ends with the process.
 */

let blocker: number | null = null;

/** Starts or stops the one blocker; a repeated request is a no-op. */
export const setKeepAwake = (on: boolean): void => {
  if (on && blocker === null) {
    blocker = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!on && blocker !== null) {
    if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    blocker = null;
  }
};

/**
 * Hidden test windows: held for the whole run whatever the server says, because it also keeps
 * App Nap off a hidden, unfocused app (which `caffeinate` does not stop and perf runs measure).
 */
let pinned = false;
export const pinKeepAwake = (): void => {
  pinned = true;
  setKeepAwake(true);
};

/** The server's word, unless a test run pinned the blocker on. */
export const serverKeepAwake = (on: boolean): void => {
  if (!pinned) setKeepAwake(on);
};
