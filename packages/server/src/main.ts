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

runEntry((message) => parentPort.postMessage(message));
