import { runEntry } from "./boot.js";

// Runnable without Electron: SERVER_READY goes to stdout as one JSON line.
runEntry((message) => console.log(JSON.stringify(message)));
