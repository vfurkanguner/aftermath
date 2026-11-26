import { runEntry } from "./boot.js";

// Electron's utilityProcess adds `parentPort` to `process`; plain Node has none.
interface ParentPort {
  postMessage(message: unknown): void;
}
const { parentPort } = process as NodeJS.Process & { parentPort?: ParentPort };

if (parentPort === undefined) {
  console.error("main.js must run inside an Electron utilityProcess (no parentPort)");
  process.exit(1);
}

// postMessage has no flush callback; give the IPC channel a moment before an exit.
const POST_FLUSH_MS = 100;

runEntry(async (message) => {
  parentPort.postMessage(message);
  await new Promise((resolve) => setTimeout(resolve, POST_FLUSH_MS));
});
