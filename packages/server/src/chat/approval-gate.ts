import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import {
  ApprovalNotPending,
  type ApprovalDecision,
  type ApprovalResolution,
  type PermissionMode,
  type ToolAsk,
} from "@aftermath/contracts";
import { Context, Deferred, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { ThreadHub } from "./hub.js";

export const WRITE_TOOLS: ReadonlyArray<string> = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
export const READ_ONLY_TOOLS: ReadonlyArray<string> = [
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
  "TodoWrite",
  "Task",
  "Agent",
];

/** Shown as the path of an outside-cwd write whose target could not be read. */
const UNKNOWN_PATH = "(unknown path)";
const PARENT = "..";

export type Decision =
  | { readonly kind: "allow" }
  | { readonly kind: "ask"; readonly reason: "ask-mode"; readonly allowAlways: true }
  | {
      readonly kind: "ask";
      readonly reason: "outside-cwd";
      readonly path: string;
      readonly allowAlways: false;
    };

export interface DecideInput {
  readonly mode: PermissionMode;
  readonly toolName: string;
  readonly input: unknown;
  readonly cwd: string;
  readonly alwaysAllowed: ReadonlyArray<string>;
  /** The agent's own "outside the allowed dirs" flag (e.g. a Bash redirect); always outside-cwd. */
  readonly blockedPath?: string | undefined;
}

/**
 * Realpath of the deepest existing ancestor, with the missing tail appended. `..` is
 * resolved physically for the existing part (realpath walks symlinks first); the tail
 * does not exist, so it has no symlinks and lexical joining is exact.
 */
const realpathDeep = (absolute: string): string => {
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new Error("no existing ancestor");
      tail.push(basename(current));
      current = parent;
    }
  }
};

/** `target` against `cwd` without lexical `..` folding (a symlinked dir's `..` is physical). */
const resolveReal = (cwd: string, target: string): string =>
  realpathDeep(isAbsolute(target) ? target : `${cwd}${sep}${target}`);

const isInside = (realCwd: string, realTarget: string): boolean => {
  const rel = relative(realCwd, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel !== PARENT && !rel.startsWith(`${PARENT}${sep}`));
};

const writeTarget = (input: unknown): unknown => {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  return record.file_path ?? record.notebook_path;
};

/** The outside-cwd path to show, or None when the request is inside the cwd. Never throws. */
const outsidePath = (
  cwd: string,
  toolName: string,
  input: unknown,
  blockedPath: string | undefined,
): Option.Option<string> => {
  if (blockedPath !== undefined) {
    try {
      return Option.some(resolveReal(cwd, blockedPath));
    } catch {
      return Option.some(blockedPath);
    }
  }
  if (!WRITE_TOOLS.includes(toolName)) return Option.none();
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return Option.some(UNKNOWN_PATH);
  try {
    const realTarget = resolveReal(cwd, target);
    return isInside(realpathDeep(cwd), realTarget) ? Option.none() : Option.some(realTarget);
  } catch {
    // Anything we cannot resolve is treated as outside: the owner decides.
    return Option.some(target);
  }
};

/** Rule 1 alone: a write tool whose target resolves outside `cwd` (symlinks resolved). */
export const isOutsideCwd = (cwd: string, toolName: string, input: unknown): boolean => {
  try {
    return Option.isSome(outsidePath(cwd, toolName, input, undefined));
  } catch {
    return true;
  }
};

/** The single approval policy, rules in order. */
export const decide = (d: DecideInput): Decision => {
  const outside = outsidePath(d.cwd, d.toolName, d.input, d.blockedPath);
  if (Option.isSome(outside)) {
    return { kind: "ask", reason: "outside-cwd", path: outside.value, allowAlways: false };
  }
  if (d.mode === "auto") return { kind: "allow" };
  if (READ_ONLY_TOOLS.includes(d.toolName)) return { kind: "allow" };
  if (d.alwaysAllowed.includes(d.toolName)) return { kind: "allow" };
  return { kind: "ask", reason: "ask-mode", allowAlways: true };
};

interface Pending {
  readonly threadId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly allowAlways: boolean;
  readonly deferred: Deferred.Deferred<"allow" | "deny">;
}

export class ApprovalGate extends Context.Service<
  ApprovalGate,
  {
    /** Opens `turnId` for approvals; asks for any other turn of the thread are denied. */
    readonly beginTurn: (threadId: string, turnId: string) => Effect.Effect<void>;
    readonly approve: (
      threadId: string,
      turnId: string,
      ask: ToolAsk,
    ) => Effect.Effect<"allow" | "deny">;
    readonly respond: (
      threadId: string,
      requestId: string,
      decision: ApprovalDecision,
    ) => Effect.Effect<void, ApprovalNotPending>;
    /** Cancels every pending request of the thread (→ deny) and closes it for new ones. */
    readonly cancelAll: (threadId: string) => Effect.Effect<void>;
  }
>()("aftermath/ApprovalGate") {}

export const approvalGateLayer = Layer.effect(
  ApprovalGate,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const hub = yield* ThreadHub;
    const pending = new Map<string, Pending>();
    /** threadId → the turn currently allowed to ask. */
    const openTurns = new Map<string, string>();

    const pendingOf = (threadId: string) =>
      [...pending.entries()].filter(([, p]) => p.threadId === threadId);

    const approve = (threadId: string, turnId: string, ask: ToolAsk) =>
      Effect.gen(function* () {
        // The thread's current mode and always-list, read on every call.
        const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
        if (Option.isNone(thread)) return "deny" as const;
        const project = yield* Projects.get(thread.value.projectId).pipe(Effect.provideContext(db));
        if (Option.isNone(project)) return "deny" as const;
        const decision = decide({
          mode: thread.value.permissionMode,
          toolName: ask.toolName,
          input: ask.input,
          cwd: project.value.path,
          alwaysAllowed: thread.value.alwaysAllowedTools,
          blockedPath: ask.blockedPath,
        });
        if (decision.kind === "allow") return "allow" as const;

        const requestId = randomUUID();
        const deferred = yield* Deferred.make<"allow" | "deny">();
        // Registering and persisting the request share the thread lock with
        // cancelAll, so a request can never land after its turn was closed.
        const opened = yield* hub.serialize(threadId, (append) =>
          Effect.gen(function* () {
            if (openTurns.get(threadId) !== turnId) return false;
            pending.set(requestId, {
              threadId,
              turnId,
              toolName: ask.toolName,
              allowAlways: decision.allowAlways,
              deferred,
            });
            yield* append(turnId, {
              type: "approval-request",
              requestId,
              toolCallId: ask.toolCallId,
              toolName: ask.toolName,
              input: ask.input,
              reason: decision.reason,
              path: decision.reason === "outside-cwd" ? decision.path : null,
              allowAlways: decision.allowAlways,
            });
            yield* hub.setStatus(threadId, "awaiting-approval");
            return true;
          }),
        );
        if (!opened) return "deny" as const;
        return yield* Deferred.await(deferred);
      });

    /** After a resolution (under the thread lock): back to `running` once nothing else waits. */
    const settleStatus = (threadId: string) =>
      Effect.suspend(() =>
        pendingOf(threadId).length === 0 && hub.status(threadId) === "awaiting-approval"
          ? hub.setStatus(threadId, "running")
          : Effect.void,
      );

    const respond = (threadId: string, requestId: string, decision: ApprovalDecision) =>
      hub
        .serialize(threadId, (append) =>
          Effect.gen(function* () {
            const request = pending.get(requestId);
            if (request === undefined || request.threadId !== threadId) {
              return yield* Effect.fail(new ApprovalNotPending({ requestId }));
            }
            // approve-always on a request that cannot be remembered is a single approve.
            const remember = decision === "approve-always" && request.allowAlways;
            const recorded: ApprovalResolution =
              decision === "approve-always" && !remember ? "approve" : decision;
            // Persist first: if the write fails the request stays pending and can be answered again.
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: recorded,
            });
            pending.delete(requestId);
            yield* Deferred.succeed(request.deferred, decision === "deny" ? "deny" : "allow");
            yield* settleStatus(threadId);
            if (remember) {
              yield* Threads.addAlwaysAllowed(threadId, request.toolName).pipe(
                Effect.provideContext(db),
              );
            }
          }),
        );

    const cancelAll = (threadId: string) =>
      hub.serialize(threadId, (append) =>
        Effect.gen(function* () {
          openTurns.delete(threadId);
          for (const [requestId, request] of pendingOf(threadId)) {
            pending.delete(requestId);
            // Unblock the agent before the write, so a DB failure cannot leave it waiting.
            yield* Deferred.succeed(request.deferred, "deny");
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: "cancelled",
            });
          }
          yield* settleStatus(threadId);
        }),
      );

    const beginTurn = (threadId: string, turnId: string) =>
      Effect.sync(() => {
        openTurns.set(threadId, turnId);
      });

    return ApprovalGate.of({ beginTurn, approve, respond, cancelAll });
  }),
);
