import { runEntry } from "./boot.js";

// Electron utilityProcess entry: the parent port carries SERVER_READY.
runEntry((message) =>
  (process as { parentPort?: { postMessage(m: unknown): void } }).parentPort?.postMessage(message),
);
