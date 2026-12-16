import { SERVER_CONFIG, type SERVER_READY } from "@aftermath/contracts";
import { Option, Schema } from "effect";
import { type Report, runEntry } from "./boot.js";
import { makeParentShellPort, type ParentPortLike } from "./notify/shell-port.js";
import { installServerLog } from "./server-log.js";

type MessageListener = (event: { data: unknown }) => void;

// Electron's utilityProcess adds `parentPort` to `process` (an EventEmitter); plain Node has none.
interface ParentPort {
  postMessage(message: unknown): void;
  once(event: "message", listener: MessageListener): void;
  on(event: "message", listener: MessageListener): unknown;
  off(event: "message", listener: MessageListener): unknown;
}
const { parentPort } = process as NodeJS.Process & { parentPort?: ParentPort };

if (parentPort === undefined) {
  console.error("main.js must run inside an Electron utilityProcess (no parentPort)");
  process.exit(1);
}

// Owner 2026-12-16 (AFT-524): the desktop server's output is kept in a rotating log
// (~/Library/Logs/Aftermath/server.log, 7 days, secrets masked), from its first line on.
if (process.platform === "darwin") installServerLog();

// postMessage has no flush callback; give the IPC channel a moment before an exit.
const POST_FLUSH_MS = 100;
const EXIT_FAILED = 1;
const decodeConfig = Schema.decodeUnknownOption(SERVER_CONFIG);
/** Shell messages kept until the notifier listens (the newest ones; window state is latest-wins). */
const EARLY_MESSAGES_MAX = 16;

/**
 * The parent port as the shell port sees it, listening from right after the config message: the
 * main posts its window state as soon as the server reports ready, possibly before the notifier's
 * listener is attached, so messages that arrive with no listener are kept (the newest
 * `EARLY_MESSAGES_MAX`: an overflow drops the oldest) and handed to the first listener. After
 * that, only live listeners hear.
 */
const bufferedPort = (port: ParentPort): ParentPortLike => {
  const listeners = new Set<MessageListener>();
  let early: Array<{ data: unknown }> | null = [];
  port.on("message", (event) => {
    if (listeners.size === 0) {
      if (early === null) return;
      early.push(event);
      if (early.length > EARLY_MESSAGES_MAX) early.shift();
      return;
    }
    for (const listener of [...listeners]) listener(event);
  });
  return {
    postMessage: (message) => port.postMessage(message),
    on: (_event, listener) => {
      listeners.add(listener);
      const queued = early;
      early = null;
      for (const event of queued ?? []) listener(event);
      return undefined;
    },
    off: (_event, listener) => {
      listeners.delete(listener);
      return undefined;
    },
  };
};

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
  const { token, port, dataDir, profile, dataKey, authUrl, accountToken, mcpSecrets } = config.value;
  // From here on the port also carries the main's SHELL_TO_SERVER messages (window state,
  // notification clicks and closes) and the notifier's SERVER_TO_SHELL ones.
  const shellPort = makeParentShellPort(bufferedPort(parentPort));
  runEntry(
    {
      token,
      ...(port === undefined ? {} : { port }),
      ...(dataDir === undefined ? {} : { dataDir }),
      ...(profile === undefined ? {} : { profile }),
      // Remote access: the Keychain's data key (never logged, never on disk).
      ...(dataKey === undefined ? {} : { dataKey }),
      // Account sign-in: the auth Worker's URL, and the Keychain's Worker refresh token (memory only).
      ...(authUrl === undefined ? {} : { authUrl }),
      ...(accountToken === undefined ? {} : { accountToken }),
      // MCP servers: the managed servers' secrets, from the Keychain (memory only).
      ...(mcpSecrets === undefined ? {} : { mcpSecrets }),
    },
    report,
    shellPort,
  );
});
