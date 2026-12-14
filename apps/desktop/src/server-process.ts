import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DIAGNOSTICS_ENV,
  type Profile,
  SERVER_READY,
  SERVER_TO_SHELL,
  type SERVER_CONFIG,
  type SHELL_TO_SERVER,
} from "@aftermath/contracts";
import { Option, Schema } from "effect";
import { app, utilityProcess, type UtilityProcess } from "electron";
import { serverKeepAwake } from "./keep-awake.js";

const READY_TIMEOUT_MS = 10_000;
const TOKEN_BYTES = 32;
/** At most this many respawns inside `RESPAWN_WINDOW_MS`; one more exit stops the server for good. */
export const MAX_RESPAWNS = 3;
const RESPAWN_WINDOW_MS = 60_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const decodeReady = Schema.decodeUnknownOption(SERVER_READY);
const decodeShell = Schema.decodeUnknownOption(SERVER_TO_SHELL);

/** Env names the server child must never inherit from the desktop's own environment. */
const TOKEN_ENV = "AFTERMATH_TOKEN";
/** The config message carries the data dir now; env must not offer a second answer. */
const DATA_DIR_ENV = "AFTERMATH_DATA_DIR";
/** A packaged app hands the server none of its own variables but the version. */
const APP_ENV_PREFIX = "AFTERMATH_";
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

/** What the desktop resolved at launch (`resolveProfile`), handed to every server it starts. */
export interface ServerLaunch {
  readonly profile: Profile;
  readonly dataDir: string;
  /**
   * The Keychain's data key, account token and MCP secrets, read for every child (a respawn gets
   * them as they are now). Throwing fails that start.
   */
  readonly secrets?: () => Pick<SERVER_CONFIG, "dataKey" | "accountToken" | "mcpSecrets">;
  /** Account sign-in: the auth Worker's URL (`auth-url.ts`); absent: no account sign-in. */
  readonly authUrl?: string | undefined;
}

/** Resolves the server entry: the monorepo build output next to the desktop app. */
const serverMainPath = (): string => {
  const candidate = path.resolve(here, "../../../packages/server/dist/main.js");
  if (!existsSync(candidate)) {
    throw new Error(`Server bundle not found at ${candidate}. Run the server build first.`);
  }
  return candidate;
};

declare const __AFTERMATH_BUILT_AT__: string | undefined;
/** When this desktop build was made (ISO, baked in by vite.config.ts); "" when unbuilt (tests). */
const BUILT_AT = typeof __AFTERMATH_BUILT_AT__ === "string" ? __AFTERMATH_BUILT_AT__ : "";
const BUILT_AT_ENV = "AFTERMATH_BUILT_AT";

/**
 * The child inherits the full environment (PATH/HOME for spawned CLIs) minus any token and
 * the data dir (the config message carries it). A packaged app strips every `AFTERMATH_*`
 * variable, not a list, so no test switch survives; AFTERMATH_VERSION is set last and wins.
 * AFTERMATH_BUILT_AT (the build time) lets the server tell a stale build's problem reports
 * from new ones (`builtBeforeLastFix`). An unpackaged run's own AFTERMATH_BUILT_AT wins (e2e
 * launches set it: "" for unknown, or a time before a harness card's Done); a packaged app
 * strips it, so there only the baked-in time counts.
 */
const childEnv = (version: string): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (app.isPackaged && key.startsWith(APP_ENV_PREFIX)) continue;
    env[key] = value;
  }
  delete env[TOKEN_ENV];
  delete env[DATA_DIR_ENV];
  const builtAt = env[BUILT_AT_ENV] ?? BUILT_AT;
  delete env[BUILT_AT_ENV];
  return { ...env, ...selfUpdateEnv(), AFTERMATH_VERSION: version, ...(builtAt === "" ? {} : { [BUILT_AT_ENV]: builtAt }) };
};

/**
 * Self-update: a packaged app tells its server the commit it was built from (the asar
 * `package.json`'s `aftermathBuild.commit`, stamped by scripts/package.mjs), the `.app` it runs
 * from and its own pid (the swap script waits for it to exit). A dev run gets none: the server's
 * self-update stays off.
 */
const selfUpdateEnv = (): Record<string, string> => {
  if (!app.isPackaged) return {};
  try {
    const manifest = JSON.parse(readFileSync(path.join(app.getAppPath(), "package.json"), "utf8")) as {
      aftermathBuild?: { commit?: unknown };
    };
    const commit = manifest.aftermathBuild?.commit;
    if (typeof commit !== "string") return {};
    // …/Aftermath.app/Contents/MacOS/Aftermath → …/Aftermath.app
    const bundle = path.resolve(process.execPath, "../../..");
    return { AFTERMATH_BUILD_SHA: commit, AFTERMATH_APP_BUNDLE: bundle, AFTERMATH_APP_PID: String(process.pid) };
  } catch {
    return {};
  }
};

/**
 * Forks the server and hands it `token`, the data dir and the profile (and `port`, when
 * given) in its first parentPort message. Resolves once it reports ready.
 */
export const startServerProcess = (
  version: string,
  launch: ServerLaunch,
  token: string,
  port?: number,
  onShellMessage?: (m: SERVER_TO_SHELL) => void,
): Promise<RunningServer> =>
  new Promise((resolve, reject) => {
    // Before the fork: a Keychain failure rejects with no child left waiting for its config.
    const secrets = launch.secrets?.() ?? {};
    const child = utilityProcess.fork(serverMainPath(), [], {
      env: childEnv(version),
      stdio: "inherit",
      ...(diagnosticsEnabled() ? { execArgv: [EXPOSE_GC_FLAG] } : {}),
    });
    const config: SERVER_CONFIG = {
      type: "config",
      token,
      ...(port === undefined ? {} : { port }),
      dataDir: launch.dataDir,
      profile: launch.profile,
      ...(launch.authUrl === undefined ? {} : { authUrl: launch.authUrl }),
      ...secrets,
    };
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
      if (Option.isSome(msg)) {
        const ready = msg.value;
        if (ready.type === "ready") settle(() => resolve({ port: ready.port, token, child }));
        else fail(ready.message);
        return;
      }
      const shell = decodeShell(raw);
      // A malformed message is dropped and logged without its content (it may carry user text).
      if (Option.isNone(shell)) {
        console.error("[desktop] dropped a malformed message from the server");
        return;
      }
      onShellMessage?.(shell.value);
    });
    child.on("exit", (code) => fail(`Server exited with code ${code} before it was ready`));
  });

export interface SupervisedServer {
  readonly endpoint: ServerEndpoint;
  /**
   * Stops watching and sends the current child SIGTERM (app quit); resolves once it has exited
   * (its graceful close ran: PTYs ended, records flushed, DB closed) or after `graceMs`.
   */
  readonly stop: (graceMs: number) => Promise<void>;
  /** Posts to the CURRENT child (a respawn replaces it); a dead child drops the message. */
  readonly post: (m: SHELL_TO_SERVER) => void;
}

/** Callbacks `superviseServer` wires to every child it starts, the respawns included. */
export interface ServerHooks {
  /** A decoded server → shell message. */
  readonly onShellMessage?: (m: SERVER_TO_SHELL) => void;
  /** A child reported ready (first start and every respawn). */
  readonly onReady?: () => void;
}

/**
 * Starts the server and keeps it alive: an exit after ready respawns it on the same
 * port and token, so the renderer's reconnect loop recovers without a reload. More
 * than `MAX_RESPAWNS` exits within 60 s, or a respawn that fails, calls `onStopped`
 * with the last error and gives up.
 */
export const superviseServer = async (
  version: string,
  launch: ServerLaunch,
  onStopped: (lastError: string) => void,
  hooks: ServerHooks = {},
): Promise<SupervisedServer> => {
  const token = newToken();
  let current = await startServerProcess(version, launch, token, undefined, hooks.onShellMessage);
  const { port } = current;
  let stopped = false;
  let exits: number[] = [];

  const watch = (server: RunningServer): void => {
    server.child.once("exit", (code) => {
      // A server that died never said "let go": its keep-awake ends with it (a respawned one
      // decides again from scratch).
      serverKeepAwake(false);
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
      startServerProcess(version, launch, token, port, hooks.onShellMessage).then(
        (next) => {
          if (stopped) {
            next.child.kill();
            return;
          }
          current = next;
          console.error(`[desktop] server ready on port ${next.port} (respawned)`);
          watch(next);
          hooks.onReady?.();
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
  hooks.onReady?.();

  return {
    endpoint: { port, token },
    stop: (graceMs) => {
      stopped = true;
      const child = current.child;
      if (child.pid === undefined) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    },
    post: (m) => {
      try {
        current.child.postMessage(m);
      } catch {
        // The child is gone; the respawn re-announces the window state when it is ready.
      }
    },
  };
};
