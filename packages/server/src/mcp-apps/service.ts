import { randomUUID } from "node:crypto";
import {
  appCallable,
  boundResult,
  DbError,
  MCP_APP_TEXT_MAX,
  type McpAppOpened,
  McpAppUnavailable,
  type McpAppUnavailableReason,
  type McpConnection,
  modelContextBlock,
  normaliseMcpName,
  NotFound,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { ApprovalGate } from "../chat/approval-gate.js";
import { ChatService } from "../chat/chat-service.js";
import * as McpAppViews from "../db/mcp-app-views.js";
import type { McpAppViewRow } from "../db/mcp-app-views.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { HtmlRenders } from "../frames/html-renders.js";
import { workdirFor } from "../workdir.js";
import { configuredConnection } from "./config-servers.js";
import { type ConnectionRegistry, mcpConnections } from "./connections.js";
import { makeMcpProxy, type McpProxy } from "./proxy.js";

/*
 * MCP Apps, the host side of a view's requests (spec 2026-12-07 §3.3). Every capability is
 * mediated here: tools of the view's own server only, `app`-visible only, through the approval gate;
 * resource reads on that server; `ui/message` as the owner's message; model context for the next
 * owner message. Connection configs and the server's answers are never logged.
 */

const DB_MESSAGE = "A database error occurred.";
/** A view may send at most this many requests per window. */
const RATE_MAX = 20;
const RATE_WINDOW_MS = 10_000;
/**
 * Whether the host can really reach a view's server is learnt by dialling it (`tools/list`), not by
 * a config existing: a server that needs OAuth, refuses a second instance or lacks an env var it got
 * from the CLI fails here. `open` waits at most `PROBE_WAIT_MS` (a slow start is not a failure); a
 * success is kept, a failure is retried after `PROBE_FAILURE_TTL_MS`.
 */
const PROBE_WAIT_MS = 5_000;
const PROBE_FAILURE_TTL_MS = 30_000;

export const READ_ONLY_MESSAGE = (server: string) => `This view is read-only: Aftermath can't connect to ${server} on its own.`;

type AppError = McpAppUnavailable | NotFound | DbError;

export interface McpAppsShape {
  readonly open: (threadId: string, toolCallId: string) => Effect.Effect<McpAppOpened, AppError>;
  readonly callTool: (threadId: string, toolCallId: string, name: string, args: Schema.Json) => Effect.Effect<Schema.Json, AppError>;
  readonly readResource: (threadId: string, toolCallId: string, uri: string) => Effect.Effect<Schema.Json, AppError>;
  readonly message: (threadId: string, toolCallId: string, text: string) => Effect.Effect<void, AppError>;
  readonly modelContext: (threadId: string, toolCallId: string, text: string) => Effect.Effect<void, AppError>;
}

export class McpApps extends Context.Service<McpApps, McpAppsShape>()("aftermath/McpApps") {}

const unavailable = (reason: McpAppUnavailableReason, message: string) => Effect.fail(new McpAppUnavailable({ reason, message }));
const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : "failed").slice(0, 300);

export interface McpAppsOptions {
  readonly proxy?: McpProxy;
  readonly connections?: ConnectionRegistry;
  /** Test seam: a configured server by project path and name. */
  readonly configured?: (projectPath: string, server: string) => Promise<McpConnection | null>;
  /** An enabled Aftermath-managed server of the project by name (Settings › MCP servers); it wins over a configured one. */
  readonly managed?: (projectId: string, server: string) => Promise<McpConnection | null>;
}

export const mcpAppsLayer = (opts: McpAppsOptions = {}) =>
  Layer.effect(
    McpApps,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);
      const renders = yield* HtmlRenders;
      const gate = yield* ApprovalGate;
      const chat = yield* ChatService;
      const proxy = opts.proxy ?? makeMcpProxy();
      yield* Effect.addFinalizer(() => Effect.promise(() => proxy.closeAll()));
      const connections = opts.connections ?? mcpConnections;
      const configured = opts.configured ?? ((path: string, server: string) => configuredConnection(path, server));
      const managed = opts.managed ?? (() => Promise.resolve(null));
      /** threadId → server → the last context a view of it shared. */
      const contexts = new Map<string, Map<string, string>>();
      const rates = new Map<string, number[]>();
      /** (cwd, server, connection) → the last dial's outcome. */
      const probes = new Map<string, { readonly ok: boolean; readonly at: number }>();
      const probeKey = (cwd: string, server: string, connection: McpConnection) => JSON.stringify([cwd, server, connection]);
      const noteProbe = (key: string, ok: boolean) => {
        probes.delete(key);
        probes.set(key, { ok, at: Date.now() });
        while (probes.size > 256) {
          const oldest = probes.keys().next();
          if (oldest.done === true) break;
          probes.delete(oldest.value);
        }
      };
      /** True: reachable (or still connecting after the wait); false: the dial failed. */
      const probe = (cwd: string, server: string, connection: McpConnection) =>
        Effect.promise(async () => {
          const key = probeKey(cwd, server, connection);
          const known = probes.get(key);
          if (known !== undefined && (known.ok || Date.now() - known.at < PROBE_FAILURE_TTL_MS)) return known.ok;
          const dial = proxy.listTools(cwd, server, connection).then(
            () => {
              noteProbe(key, true);
              return true;
            },
            () => {
              noteProbe(key, false);
              return false;
            },
          );
          const wait = new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(true), PROBE_WAIT_MS);
            t.unref?.();
          });
          return Promise.race([dial, wait]);
        });

      // `ui/update-model-context`: the owner's next message carries it, once.
      chat.addTurnInputPrefix((threadId) => {
        const entries = contexts.get(threadId);
        if (entries === undefined || entries.size === 0) return "";
        contexts.delete(threadId);
        return modelContextBlock([...entries].map(([server, text]) => ({ server, text })));
      });

      const dbBoundary = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.catchDefect(() => Effect.fail(new DbError({ message: DB_MESSAGE }))));

      const rowOf = (threadId: string, toolCallId: string) =>
        Effect.gen(function* () {
          const row = yield* McpAppViews.get(threadId, toolCallId).pipe(withDb, Effect.orDie);
          if (Option.isNone(row)) return yield* Effect.fail(new NotFound({ what: "mcp app", id: toolCallId }));
          return row.value;
        });

      const limited = (threadId: string, toolCallId: string) =>
        Effect.suspend(() => {
          const key = `${threadId}\u0000${toolCallId}`;
          const now = Date.now();
          const recent = (rates.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
          if (recent.length >= RATE_MAX) return unavailable("busy", "Too many requests from this view.");
          recent.push(now);
          rates.set(key, recent);
          // Views whose window has passed are forgotten, so the map stays as small as the live ones.
          for (const [other, times] of rates) {
            if (times.every((t) => now - t >= RATE_WINDOW_MS)) rates.delete(other);
          }
          return Effect.void;
        });

      /** The thread's workdir and project path. */
      const placeOf = (row: McpAppViewRow) =>
        Effect.gen(function* () {
          const thread = yield* Threads.get(row.threadId).pipe(withDb);
          if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: row.threadId }));
          const project = yield* Projects.get(thread.value.projectId).pipe(withDb, Effect.orDie);
          if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: thread.value.projectId }));
          const workdir = yield* workdirFor(thread.value.projectId, row.threadId).pipe(withDb, Effect.orDie);
          return { thread: thread.value, projectPath: project.value.path, cwd: workdir.path };
        });

      /**
       * How to reach the view's server: the turn's own, else the project's managed server of that
       * name (Aftermath's beat the CLI's own, as on a turn), else the configs; null when it cannot be dialled.
       */
      const connectionOf = (row: McpAppViewRow, place: { readonly projectPath: string; readonly thread: { readonly projectId: string } }) =>
        Effect.suspend(() => {
          const known = connections.get(row.threadId, row.server);
          if (known !== undefined) return Effect.succeed(known);
          return Effect.promise(async () => {
            const own = await managed(place.thread.projectId, row.server).catch(() => null);
            return own ?? (await configured(place.projectPath, row.server).catch(() => null));
          });
        });

      const reachable = (threadId: string, toolCallId: string) =>
        Effect.gen(function* () {
          yield* limited(threadId, toolCallId);
          const row = yield* rowOf(threadId, toolCallId);
          const place = yield* placeOf(row);
          // Nobody owns a click in a card's or an unattended chat's view.
          if (place.thread.card !== undefined || place.thread.unattended === true) {
            return yield* unavailable("denied", "This view is read-only in a card's or a scheduled thread.");
          }
          const connection = yield* connectionOf(row, place);
          if (connection === null) return yield* unavailable("read-only", READ_ONLY_MESSAGE(row.server));
          return { row, place, connection };
        });

      const open: McpAppsShape["open"] = (threadId, toolCallId) =>
        dbBoundary(
          Effect.gen(function* () {
            const row = yield* rowOf(threadId, toolCallId);
            const place = yield* placeOf(row);
            const connection = yield* connectionOf(row, place);
            const owned = place.thread.card === undefined && place.thread.unattended !== true;
            // Read-only with its note unless the host's own connection really works (card spec).
            const reachableNow = connection !== null && owned ? yield* probe(place.cwd, row.server, connection) : false;
            return {
              url: renders.grantApp(place.thread.projectId, row.html, row.csp),
              toolName: row.tool,
              toolDescription: row.toolDescription,
              toolInput: row.toolInput,
              toolResult: row.result,
              prefersBorder: row.prefersBorder,
              interactive: reachableNow,
            };
          }),
        );

      const callTool: McpAppsShape["callTool"] = (threadId, toolCallId, name, args) =>
        dbBoundary(
          Effect.gen(function* () {
            const { row, place, connection } = yield* reachable(threadId, toolCallId);
            const key = probeKey(place.cwd, row.server, connection);
            const tools = yield* Effect.tryPromise({
              try: () => proxy.listTools(place.cwd, row.server, connection),
              catch: () => {
                noteProbe(key, false);
                return new McpAppUnavailable({ reason: "read-only", message: READ_ONLY_MESSAGE(row.server) });
              },
            });
            noteProbe(key, true);
            const tool = tools.find((t) => t.name === name);
            if (tool === undefined || !appCallable(tool._meta)) {
              return yield* unavailable("not-app-tool", `${name} is not a tool this view may call.`);
            }
            const decision = yield* gate.approveAppCall(threadId, row.turnId, {
              toolCallId: `app-${randomUUID()}`,
              toolName: `mcp__${normaliseMcpName(row.server)}__${name}`,
              input: args,
            });
            if (decision !== "allow") return yield* unavailable("denied", "The call was not allowed.");
            const result = yield* Effect.tryPromise({
              try: () => proxy.callTool(place.cwd, row.server, connection, name, args),
              catch: (cause) => new McpAppUnavailable({ reason: "failed", message: errorText(cause) }),
            });
            return boundResult(result);
          }),
        );

      const readResource: McpAppsShape["readResource"] = (threadId, toolCallId, uri) =>
        dbBoundary(
          Effect.gen(function* () {
            const { row, place, connection } = yield* reachable(threadId, toolCallId);
            const result = yield* Effect.tryPromise({
              try: () => proxy.readResource(place.cwd, row.server, connection, uri),
              catch: (cause) => new McpAppUnavailable({ reason: "failed", message: errorText(cause) }),
            });
            return boundResult(result);
          }),
        );

      /** A local owner chat only (a card's or a scheduled chat's view cannot speak for the owner). */
      const ownerView = (threadId: string, toolCallId: string) =>
        Effect.gen(function* () {
          yield* limited(threadId, toolCallId);
          const row = yield* rowOf(threadId, toolCallId);
          const place = yield* placeOf(row);
          if (place.thread.card !== undefined || place.thread.unattended === true) {
            return yield* unavailable("denied", "This view cannot send messages here.");
          }
          return row;
        });

      const message: McpAppsShape["message"] = (threadId, toolCallId, text) =>
        dbBoundary(
          Effect.gen(function* () {
            yield* ownerView(threadId, toolCallId);
            const trimmed = text.trim().slice(0, MCP_APP_TEXT_MAX);
            if (trimmed === "") return yield* unavailable("failed", "The message is empty.");
            // Decision: sent at once as the owner's message; queued like a typed one while a turn runs.
            yield* chat.queueMessage(threadId, trimmed, []).pipe(
              Effect.catchTag("AttachmentRejected", () => unavailable("failed", "The message was not sent.")),
            );
          }),
        );

      const modelContext: McpAppsShape["modelContext"] = (threadId, toolCallId, text) =>
        dbBoundary(
          Effect.gen(function* () {
            const row = yield* ownerView(threadId, toolCallId);
            const entries = contexts.get(threadId) ?? new Map<string, string>();
            const trimmed = text.trim().slice(0, MCP_APP_TEXT_MAX);
            if (trimmed === "") entries.delete(row.server);
            else entries.set(row.server, trimmed);
            contexts.set(threadId, entries);
          }),
        );

      return McpApps.of({ open, callTool, readResource, message, modelContext });
    }),
  );
