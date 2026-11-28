import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DIAGNOSTICS_ENV, SERVER_READY, type SERVER_CONFIG } from "@aftermath/contracts";
import { Option, Schema } from "effect";
import { app, utilityProcess, type UtilityProcess } from "electron";

const READY_TIMEOUT_MS = 10_000;
const TOKEN_BYTES = 32;
/** At most this many respawns inside `RESPAWN_WINDOW_MS`; one more exit stops the server for good. */
export const MAX_RESPAWNS = 3;
const RESPAWN_WINDOW_MS = 60_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const decodeReady = Schema.decodeUnknownOption(SERVER_READY);

/** Env names the server child must never inherit from the desktop's own environment. */
const TOKEN_ENV = "AFTERMATH_TOKEN";
const FAIL_BOOT_ENV = "AFTERMATH_TEST_FAIL_BOOT";
const SCRIPTED_AGENT_ENV = "AFTERMATH_TEST_SCRIPTED_AGENT";
const REMOVE_TIMEOUT_ENV = "AFTERMATH_TEST_REMOVE_TIMEOUT_MS";
/** Lets a diagnostics run force a server GC. */
const EXPOSE_GC_FLAG = "--expose-gc";
const DIAGNOSTICS_ON = "1";

/** Test-only diagnostics: never in a packaged app, whatever the environment says. */
export const diagnosticsEnabled = (): boolean =>
  !app.isPackaged && process.env[DIAGNOSTICS_ENV] === DIAGNOSTICS_ON;

export interface ServerEndpoint {
  readonly port: number;
  readonly token: string;
}

export interface RunningServer extends ServerEndpoint {
  readonly child: UtilityProcess;
}

export const newToken = (): string => randomBytes(TOKEN_BYTES).toString("hex");

/** Resolves the server entry: the monorepo build output next to the desktop app. */
const serverMainPath = (): string => {
  const candidate = path.resolve(here, "../../../packages/server/dist/main.js");
  if (!existsSync(candidate)) {
    throw new Error(`Server bundle not found at ${candidate}. Run the server build first.`);
  }
  return candidate;
};

/**
 * The child inherits the full environment (PATH/HOME for spawned CLIs) minus any token,
 * and minus the test-only switches in a packaged app; AFTERMATH_VERSION wins.
 */
const childEnv = (version: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env[TOKEN_ENV];
  if (app.isPackaged) {
    delete env[FAIL_BOOT_ENV];
    delete env[SCRIPTED_AGENT_ENV];
    delete env[REMOVE_TIMEOUT_ENV];
    delete env[DIAGNOSTICS_ENV];
  }
  return { ...env, AFTERMATH_VERSION: version };
};

/**
 * Forks the server and hands it `token` (and `port`, when given) in its first
 * parentPort message. Resolves once it reports ready.
 */
export const startServerProcess = (
  version: string,
  token: string,
  port?: number,
): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    const child = utilityProcess.fork(serverMainPath(), [], {
      env: childEnv(version),
      stdio: "inherit",
      ...(diagnosticsEnabled() ? { execArgv: [EXPOSE_GC_FLAG] } : {}),
    });
    const config: SERVER_CONFIG =
      port === undefined ? { type: "config", token } : { type: "config", token, port };
    child.postMessage(config);
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (message: string) =>
      settle(() => {
        child.kill();
        reject(new Error(message));
      });
    const timer = setTimeout(
      () => fail(`Server did not report ready within ${READY_TIMEOUT_MS / 1000}s`),
      READY_TIMEOUT_MS,
    );
    child.on("message", (raw: unknown) => {
      const msg = decodeReady(raw);
      if (Option.isNone(msg)) return;
      const ready = msg.value;
      if (ready.type === "ready") settle(() => resolve({ port: ready.port, token, child }));
      else fail(ready.message);
    });
    child.on("exit", (code) => fail(`Server exited with code ${code} before it was ready`));
  });

export interface SupervisedServer {
  readonly endpoint: ServerEndpoint;
  /** Stops watching and kills the current child (app quit). */
  readonly stop: () => void;
}

/**
 * Starts the server and keeps it alive: an exit after ready respawns it on the same
 * port and token, so the renderer's reconnect loop recovers without a reload. More
 * than `MAX_RESPAWNS` exits within 60 s, or a respawn that fails, calls `onStopped`
 * with the last error and gives up.
 */
export const superviseServer = async (
  version: string,
  onStopped: (lastError: string) => void,
): Promise<SupervisedServer> => {
  const token = newToken();
  let current = await startServerProcess(version, token);
  const { port } = current;
  let stopped = false;
  let exits: number[] = [];

  const watch = (server: RunningServer): void => {
    server.child.once("exit", (code) => {
      if (stopped) return;
      const now = Date.now();
      exits = [...exits.filter((t) => now - t < RESPAWN_WINDOW_MS), now];
      const reason = `Server exited with code ${code}`;
      if (exits.length > MAX_RESPAWNS) {
        stopped = true;
        console.error(
          `[desktop] server exited (code ${code}), not respawning: ${MAX_RESPAWNS} respawns within ${RESPAWN_WINDOW_MS / 1000}s`,
        );
        onStopped(reason);
        return;
      }
      console.error(
        `[desktop] server exited (code ${code}), respawning (${exits.length}/${MAX_RESPAWNS})`,
      );
      startServerProcess(version, token, port).then(
        (next) => {
          if (stopped) {
            next.child.kill();
            return;
          }
          current = next;
          console.error(`[desktop] server ready on port ${next.port} (respawned)`);
          watch(next);
        },
        (error: unknown) => {
          if (stopped) return;
          stopped = true;
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[desktop] server respawn failed: ${message}`);
          onStopped(`${reason}; respawn failed: ${message}`);
        },
      );
    });
  };
  watch(current);

  return {
    endpoint: { port, token },
    stop: () => {
      stopped = true;
      current.child.kill();
    },
  };
};
