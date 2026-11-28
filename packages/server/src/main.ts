import { SERVER_CONFIG, type SERVER_READY } from "@aftermath/contracts";
import { Option, Schema } from "effect";
import { type Report, runEntry } from "./boot.js";

// Electron's utilityProcess adds `parentPort` to `process`; plain Node has none.
interface ParentPort {
  postMessage(message: unknown): void;
  once(event: "message", listener: (event: { data: unknown }) => void): void;
}
const { parentPort } = process as NodeJS.Process & { parentPort?: ParentPort };

if (parentPort === undefined) {
  console.error("main.js must run inside an Electron utilityProcess (no parentPort)");
  process.exit(1);
}

// postMessage has no flush callback; give the IPC channel a moment before an exit.
const POST_FLUSH_MS = 100;
const EXIT_FAILED = 1;
const decodeConfig = Schema.decodeUnknownOption(SERVER_CONFIG);

const report: Report = async (message: SERVER_READY) => {
  parentPort.postMessage(message);
  await new Promise((resolve) => setTimeout(resolve, POST_FLUSH_MS));
};

// The token (and an optional fixed port, the data dir and the profile) arrive in the parent's first message, never
// through env or argv. Messages are queued until this listener is attached.
parentPort.once("message", ({ data }) => {
  const config = decodeConfig(data);
  if (Option.isNone(config)) {
    void Promise.resolve(report({ type: "failed", message: "invalid config message" })).finally(
      () => process.exit(EXIT_FAILED),
    );
    return;
  }
  // `dataDir` and `profile` come from the desktop; a parent that names no profile gets the
  // packaged rules (every test switch inert), see `readConfig`.
  const { token, port, dataDir, profile } = config.value;
  runEntry(
    {
      token,
      ...(port === undefined ? {} : { port }),
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(profile === undefined ? {} : { profile }),
    },
    report,
  );
});
