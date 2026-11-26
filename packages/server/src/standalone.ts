import { runEntry } from "./boot.js";

// Runnable without Electron: SERVER_READY goes to stdout as one JSON line.
// The promise resolves when the write has been flushed, so an exit may follow.
runEntry(
  (message) =>
    new Promise<void>((resolve) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
    }),
);
