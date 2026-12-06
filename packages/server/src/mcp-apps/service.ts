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
      /** threadId → server → the last context a view of it shared. */
      const contexts = new Map<string, Map<string, string>>();
      const rates = new Map<string, number[]>();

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

      /** How to reach the view's server: the turn's own, else the configs; null when it cannot be dialled. */
      const connectionOf = (row: McpAppViewRow, projectPath: string) =>
        Effect.suspend(() => {
          const known = connections.get(row.threadId, row.server);
          if (known !== undefined) return Effect.succeed(known);
          return Effect.promise(() => configured(projectPath, row.server).catch(() => null));
        });

      const reachable = (threadId: string, toolCallId: string) =>
        Effect.gen(function* () {
          yield* limited(threadId, toolCallId);
          const row = yield* rowOf(threadId, toolCallId);
          const place = yield* placeOf(row);
          // Nobody owns a click in a card's or an unattended chat's view.
          if (place.thread.card !== undefined || place.thread.unattended === true) {
            return yield* unavailable("denied", "This view is read-only in a card's or a scheduled chat.");
          }
          const connection = yield* connectionOf(row, place.projectPath);
          if (connection === null) return yield* unavailable("read-only", READ_ONLY_MESSAGE(row.server));
          return { row, place, connection };
        });

      const open: McpAppsShape["open"] = (threadId, toolCallId) =>
        dbBoundary(
          Effect.gen(function* () {
            const row = yield* rowOf(threadId, toolCallId);
            const place = yield* placeOf(row);
            const connection = yield* connectionOf(row, place.projectPath);
            return {
              url: renders.grantApp(place.thread.projectId, row.html, row.csp),
              toolName: row.tool,
              toolDescription: row.toolDescription,
              toolInput: row.toolInput,
              toolResult: row.result,
              prefersBorder: row.prefersBorder,
              interactive: connection !== null && place.thread.card === undefined && place.thread.unattended !== true,
            };
          }),
        );

      const callTool: McpAppsShape["callTool"] = (threadId, toolCallId, name, args) =>
        dbBoundary(
          Effect.gen(function* () {
            const { row, place, connection } = yield* reachable(threadId, toolCallId);
            const tools = yield* Effect.tryPromise({
              try: () => proxy.listTools(place.cwd, row.server, connection),
              catch: () => new McpAppUnavailable({ reason: "read-only", message: READ_ONLY_MESSAGE(row.server) }),
            });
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
