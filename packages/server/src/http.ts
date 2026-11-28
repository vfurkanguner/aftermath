import { timingSafeEqual } from "node:crypto";
import { type Server, createServer } from "node:http";
import { AftermathRpcs, FILES_PATH, RPC_PATH, TOKEN_QUERY_PARAM } from "@aftermath/contracts";
import { NodeHttpServer } from "@effect/platform-node";
import { Context, Duration, Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { agentRegistryLayer } from "./agents/registry.js";
import { approvalGateLayer } from "./chat/approval-gate.js";
import { chatServiceLayer } from "./chat/chat-service.js";
import { threadHubLayer } from "./chat/hub.js";
import { recoverInterruptedTurns } from "./chat/recover.js";
import { GRACEFUL_SHUTDOWN_MS, LOOPBACK_HOST, RANDOM_PORT, ServerStartError } from "./config.js";
import { dbLayer } from "./db/client.js";
import { accountHandlersLayer } from "./handlers/accounts.js";
import { makeAppHandlers } from "./handlers/app.js";
import { boardHandlersLayer } from "./handlers/board.js";
import { chatHandlersLayer } from "./handlers/chat.js";
import { makeDiagnosticsHandlers } from "./handlers/diagnostics.js";
import { dockHandlersLayer } from "./handlers/dock.js";
import { mediaHandlersLayer } from "./handlers/media.js";
import { boardServiceLayer } from "./kanban/board-service.js";
import { kanbanEngineLayer } from "./kanban/engine.js";
import { recoverCardRuns, recoverWorktrees } from "./kanban/recover.js";
import { reviewHandlersLayer } from "./handlers/review.js";
import { settingsHandlersLayer } from "./handlers/settings.js";
import { terminalHandlersLayer } from "./handlers/terminal.js";
import { usageHandlersLayer } from "./handlers/usage.js";
import { AttachmentStore, attachmentStoreLayer } from "./media/attachment-store.js";
import { filesRoute } from "./media/files-route.js";
import { mediaGrantsLayer } from "./media/grants.js";
import { perfMonitorLayer } from "./perf.js";
import { terminalServiceLayer } from "./terminal/terminal-service.js";
import { usageServiceLayer } from "./usage/usage-service.js";

const HTTP_UNAUTHORIZED = 401;

export { ServerStartError };

export interface StartServerOptions {
  readonly token: string;
  readonly dataDir: string;
  readonly version: string;
  /** Fixtures dir of the scripted fake agent; the Agent SDK when undefined. */
  readonly scriptedAgentDir: string | undefined;
  /** Serve `GetDiagnostics`; when false it fails `NotFound`. */
  readonly diagnostics: boolean;
  /** E2E only: a fixed `worktree remove` timeout (see `ServerConfig.removeTimeoutMs`). */
  readonly removeTimeoutMs?: number | undefined;
  /** E2E only: holds a removal open before its delete (see `ServerConfig.removeHoldMs`). */
  readonly removeHoldMs?: number | undefined;
  /** Fixed port to bind; a random free one when absent. */
  readonly port?: number;
}

export interface RunningServer {
  readonly port: number;
  /** Stops the listener and releases every server resource. */
  readonly close: Effect.Effect<void>;
}

const tokensMatch = (given: string | null, expected: string): boolean => {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The raw request target's path, before any normalisation: `/files/`, `/FILES` or `/x/../files` never equal `FILES_PATH`. */
const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

// Runs for every request including the WebSocket upgrade; a refusal is written
// straight to the socket, so the upgrade never completes. Exactly `FILES_PATH` passes
// without the token: that route checks its own capability.
const tokenGuard = (token: string) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (rawPathname(request.url) === FILES_PATH) return yield* effect;
        const given = new URL(request.url, "http://localhost").searchParams.get(TOKEN_QUERY_PARAM);
        if (!tokensMatch(given, token)) {
          return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED });
        }
        return yield* effect;
      }),
    { global: true },
  );

export const startServer = (
  opts: StartServerOptions,
): Effect.Effect<RunningServer, ServerStartError> =>
  Effect.gen(function* () {
    // The server lives until `close` runs (process shutdown). Resources close in
    // reverse: listener, chat engine (running turns), then the database.
    const scope = Scope.makeUnsafe();
    let nodeServer: Server | null = null;
    // WebSockets get a 1001 at once; plain requests get `GRACEFUL_SHUTDOWN_MS` to finish. A
    // connection still open after that (a stalled media range) is cut, so the process exits.
    const close = Effect.suspend(() => {
      const cut = setTimeout(() => nodeServer?.closeAllConnections(), GRACEFUL_SHUTDOWN_MS);
      cut.unref();
      return Scope.close(scope, Exit.void).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(cut))));
    });

    const db = yield* Layer.buildWithScope(dbLayer(opts.dataDir), scope).pipe(
      Effect.mapError(
        // A refusal raised by the database layer itself (`schema-newer:`) keeps its message.
        (cause) =>
          cause instanceof ServerStartError
            ? cause
            : new ServerStartError({ message: `database: ${cause.message}`, cause }),
      ),
      Effect.tapError(() => close),
    );
    const chat = chatServiceLayer.pipe(
      Layer.provideMerge(usageServiceLayer),
      Layer.provideMerge(approvalGateLayer),
      Layer.provideMerge(threadHubLayer),
      Layer.provideMerge(agentRegistryLayer(opts.scriptedAgentDir)),
      Layer.provide(Layer.succeedContext(db)),
    );
    const media = yield* Layer.buildWithScope(
      mediaGrantsLayer.pipe(
        Layer.provideMerge(attachmentStoreLayer(opts.dataDir)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(
      Effect.mapError(
        (cause) => new ServerStartError({ message: `attachments: ${cause.message}`, cause }),
      ),
      Effect.tapError(() => close),
    );
    const engine = yield* Layer.buildWithScope(
      chat.pipe(Layer.provide(Layer.succeedContext(media))),
      scope,
    ).pipe(Effect.onError(() => close));
    // Before the listener opens: no client can see a half-recovered thread or a stale upload.
    yield* recoverInterruptedTurns.pipe(
      Effect.provideContext(engine),
      Effect.provideContext(db),
      Effect.onError(() => close),
    );
    // After the turns: no card run survives a restart, and nothing is restarted (boot never
    // starts paid work). Before the engine exists, so it begins with no live run.
    yield* recoverCardRuns.pipe(Effect.provideContext(db), Effect.onError(() => close));
    // Worktree rows a quit left mid-create or mid-removal, against `git worktree list`.
    yield* recoverWorktrees.pipe(Effect.provideContext(db), Effect.onError(() => close));
    yield* Context.get(media, AttachmentStore).collectGarbage.pipe(Effect.onError(() => close));
    // After the database and before the listener: on close every PTY is killed (its finalizer
    // waits for the grace kills) before the database closes.
    const terminals = yield* Layer.buildWithScope(
      terminalServiceLayer(opts.dataDir).pipe(
        Layer.provideMerge(perfMonitorLayer),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    // The kanban engine, forked into the server scope after the chat engine (it reacts to its
    // turns), and the board service on top of it (it reads open terminals before a removal).
    const kanban = yield* Layer.buildWithScope(
      boardServiceLayer({ removeTimeoutMs: opts.removeTimeoutMs, removeHoldMs: opts.removeHoldMs }).pipe(
        Layer.provideMerge(kanbanEngineLayer),
        Layer.provide(Layer.succeedContext(terminals)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(db)),
      ),
      scope,
    ).pipe(Effect.onError(() => close));

    const handlers = Layer.mergeAll(
      makeAppHandlers({
        version: opts.version,
        dataDir: opts.dataDir,
        startedAt: new Date().toISOString(),
      }).pipe(Layer.provide(Layer.succeedContext(terminals))),
      chatHandlersLayer.pipe(Layer.provide(Layer.succeedContext(engine))),
      mediaHandlersLayer.pipe(Layer.provide(Layer.succeedContext(media))),
      dockHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db))),
      terminalHandlersLayer.pipe(Layer.provide(Layer.succeedContext(terminals))),
      reviewHandlersLayer.pipe(Layer.provide(Layer.succeedContext(db))),
      usageHandlersLayer.pipe(Layer.provide(Layer.succeedContext(engine))),
      boardHandlersLayer.pipe(Layer.provide(Layer.succeedContext(kanban))),
      // Phase 9 Task 0: stubs that fail `DbError("not wired")` until their services land.
      accountHandlersLayer,
      settingsHandlersLayer,
      makeDiagnosticsHandlers(opts.diagnostics).pipe(
        Layer.provide(Layer.succeedContext(kanban)),
        Layer.provide(Layer.succeedContext(engine)),
        Layer.provide(Layer.succeedContext(media)),
        Layer.provide(Layer.succeedContext(db)),
      ),
    );
    const rpc = RpcServer.layerHttp({
      group: AftermathRpcs,
      path: RPC_PATH,
      protocol: "websocket",
      // A renderer that reloads or crashes mid-upload frees its upload slots at once.
      onDisconnect: (clientId) => Context.get(media, AttachmentStore).dropClient(clientId),
    }).pipe(Layer.provide(handlers), Layer.provide(RpcSerialization.layerJson));
    const files = filesRoute.pipe(Layer.provide(Layer.succeedContext(media)));
    const app = Layer.mergeAll(rpc, files).pipe(Layer.provide(tokenGuard(opts.token)));
    // No per-request access log: the token-free `/files` route would let any local page or
    // process flood stderr. The server's own state lines are logged where they happen.
    const serverLayer = HttpRouter.serve(app, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(
          () => {
            nodeServer = createServer();
            return nodeServer;
          },
          {
            port: opts.port ?? RANDOM_PORT,
            host: LOOPBACK_HOST,
            gracefulShutdownTimeout: Duration.millis(GRACEFUL_SHUTDOWN_MS),
          },
        ),
      ),
    );
    const context = yield* Layer.buildWithScope(serverLayer, scope).pipe(
      Effect.tapError(() => close),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    if (server.address._tag === "UnixPathAddress") {
      yield* close;
      return yield* Effect.fail(
        new ServerStartError({ message: "server is not listening on a TCP port" }),
      );
    }
    return { port: server.address.port, close };
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ServerStartError
        ? cause
        : new ServerStartError({ message: String(cause), cause }),
    ),
  );
