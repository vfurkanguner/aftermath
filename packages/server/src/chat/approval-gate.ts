import { isAbsolute, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AGENT_BOARD_SERVER_NAME,
  ApprovalNotPending,
  type ApprovalDecision,
  type ApprovalResolution,
  type PermissionMode,
  type ToolAsk,
} from "@aftermath/contracts";
import { Context, Deferred, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Threads from "../db/threads.js";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import { excludedFor, workdirFor } from "../workdir.js";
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
  // Phase 13 (agent card tools): the board's read-only listing; its create/move/update ask in ask mode.
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_list_cards`,
];

/** Shown as the path of an outside-cwd write whose target could not be read. */
const UNKNOWN_PATH = "(unknown path)";

export type Decision =
  | { readonly kind: "allow" }
  | { readonly kind: "ask"; readonly reason: "e2e-unsandboxed"; readonly allowAlways: false }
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
  /**
   * Directories inside `cwd` that count as outside it (`excludedFor`): a root thread's
   * `.aftermath/`. A write there is `outside-cwd` (it prompts, and has no "always").
   */
  readonly excluded: ReadonlyArray<string>;
  readonly alwaysAllowed: ReadonlyArray<string>;
  /** The agent's own "outside the allowed dirs" flag (e.g. a Bash redirect); always outside-cwd. */
  readonly blockedPath?: string | undefined;
  /** Ruling K-R12: the server's own forced ask (`ToolAsk.reason`); asked in every mode, never remembered. */
  readonly forced?: "e2e-unsandboxed" | undefined;
  /** The asking turn runs sandboxed (`ToolAsk.turnSandboxed`). */
  readonly turnSandboxed?: boolean | undefined;
}

/**
 * Re-review item 1: the board tools whose call into Test (e2e) from a sandboxed turn asks the
 * owner itself (K-R12, never remembered). In ask mode the tool's own ask is the one prompt: the
 * gate lets the call through rather than ask twice. Never the other way round: an "always" given
 * in ask mode must never cover K-R12.
 */
const K_R12_TOOLS: ReadonlyArray<string> = [
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_move_card`,
  `mcp__${AGENT_BOARD_SERVER_NAME}__board_create_card`,
];
const asksForE2eItself = (d: DecideInput): boolean =>
  d.turnSandboxed === true &&
  K_R12_TOOLS.includes(d.toolName) &&
  typeof d.input === "object" &&
  d.input !== null &&
  (d.input as Record<string, unknown>).column === "test";

/**
 * The resolved target when it is outside `cwd` (or inside one of `excluded`), else None. Two
 * resolutions, and outside if EITHER is outside: physical (`..` after following symlinks, as
 * the kernel does) and lexical (`..` folded first, as a tool that normalizes the path would do).
 * Throws when anything cannot be resolved.
 */
const resolveOutside = (
  cwd: string,
  target: string,
  excluded: ReadonlyArray<string>,
): Option.Option<string> => {
  const realCwd = physicalPath(cwd);
  const outside = (real: string) =>
    !isInsideDir(realCwd, real) || excluded.some((dir) => isInsideExcluded(dir, real));
  const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
  const kernel = physicalPath(raw);
  if (outside(kernel)) return Option.some(kernel);
  const lexical = physicalPath(resolve(cwd, target));
  if (outside(lexical)) return Option.some(lexical);
  return Option.none();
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
  excluded: ReadonlyArray<string>,
): Option.Option<string> => {
  if (blockedPath !== undefined) {
    // The agent itself flagged it: outside whatever it resolves to.
    try {
      return Option.some(physicalPath(isAbsolute(blockedPath) ? blockedPath : `${cwd}${sep}${blockedPath}`));
    } catch {
      return Option.some(blockedPath);
    }
  }
  if (!WRITE_TOOLS.includes(toolName)) return Option.none();
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return Option.some(UNKNOWN_PATH);
  try {
    return resolveOutside(cwd, target, excluded);
  } catch {
    // Anything we cannot resolve is treated as outside: the owner decides.
    return Option.some(target);
  }
};

/**
 * Rule 1 alone: a write tool whose target resolves outside `cwd` or inside one of `excluded`
 * (symlinks resolved). The same rule as `decide`, so the scripted agent agrees with the gate.
 */
export const isOutsideCwd = (
  cwd: string,
  toolName: string,
  input: unknown,
  excluded: ReadonlyArray<string> = [],
): boolean => {
  try {
    return Option.isSome(outsidePath(cwd, toolName, input, undefined, excluded));
  } catch {
    return true;
  }
};

/** The single approval policy, rules in order. */
export const decide = (d: DecideInput): Decision => {
  if (d.forced === "e2e-unsandboxed") return { kind: "ask", reason: "e2e-unsandboxed", allowAlways: false };
  const outside = outsidePath(d.cwd, d.toolName, d.input, d.blockedPath, d.excluded);
  if (Option.isSome(outside)) {
    return { kind: "ask", reason: "outside-cwd", path: outside.value, allowAlways: false };
  }
  if (d.mode === "auto") return { kind: "allow" };
  if (READ_ONLY_TOOLS.includes(d.toolName)) return { kind: "allow" };
  if (asksForE2eItself(d)) return { kind: "allow" };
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
    /**
     * `onOpened` runs once the request is persisted and pending (under the thread lock), with
     * its request id and the persisted event's time: the owner is now being asked (phase 9's
     * notifier input). It never runs for a policy decision that asks nobody.
     */
    readonly approve: (
      threadId: string,
      turnId: string,
      ask: ToolAsk,
      onOpened?: (requestId: string, at: string) => Effect.Effect<void>,
    ) => Effect.Effect<"allow" | "deny">;
    readonly respond: (
      threadId: string,
      requestId: string,
      decision: ApprovalDecision,
    ) => Effect.Effect<void, ApprovalNotPending>;
    /** Cancels every pending request of the thread (→ deny) and closes it for new ones. */
    readonly cancelAll: (threadId: string) => Effect.Effect<void>;
    /** Diagnostics: counts only. */
    readonly stats: () => { readonly pending: number; readonly openTurns: number };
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

    const approve = (
      threadId: string,
      turnId: string,
      ask: ToolAsk,
      onOpened?: (requestId: string, at: string) => Effect.Effect<void>,
    ) =>
      Effect.gen(function* () {
        // The thread's current mode and always-list, read on every call.
        const thread = yield* Threads.get(threadId).pipe(Effect.provideContext(db));
        if (Option.isNone(thread)) return "deny" as const;
        // The thread's own workdir (a card's worktree, or the project root) is the boundary.
        const workdir = yield* workdirFor(thread.value.projectId, threadId).pipe(
          Effect.provideContext(db),
          Effect.option,
        );
        if (Option.isNone(workdir)) return "deny" as const;
        const excluded = yield* excludedFor(threadId).pipe(Effect.provideContext(db));
        const decision = decide({
          mode: thread.value.permissionMode,
          toolName: ask.toolName,
          input: ask.input,
          cwd: workdir.value.path,
          excluded,
          alwaysAllowed: thread.value.alwaysAllowedTools,
          blockedPath: ask.blockedPath,
          forced: ask.reason,
          turnSandboxed: ask.turnSandboxed,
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
            const event = yield* append(turnId, {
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
            if (onOpened !== undefined) yield* onOpened(requestId, event.at);
            return true;
          }),
        );
        if (!opened) return "deny" as const;
        // The agent may stop waiting (the SDK aborts its canUseTool call, or the stream is
        // cut): the card must not stay answerable for a tool that will never run.
        return yield* Deferred.await(deferred).pipe(
          Effect.onInterrupt(() => abandon(threadId, requestId)),
        );
      });

    /** Cancels one request whose waiter is gone; a no-op once it was answered or cancelled. */
    const abandon = (threadId: string, requestId: string) =>
      hub
        .serialize(threadId, (append) =>
          Effect.gen(function* () {
            const request = pending.get(requestId);
            if (request === undefined) return;
            pending.delete(requestId);
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: "cancelled",
            });
            yield* settleStatus(threadId);
          }),
        )
        // Best effort (e.g. the database is closing at shutdown): boot recovery cancels
        // whatever is still pending.
        .pipe(Effect.catchCause(() => Effect.void));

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
            // Every write happens before the approval takes effect: if one fails, the
            // request stays pending and can be answered again (addAlwaysAllowed is idempotent).
            if (remember) {
              yield* Threads.addAlwaysAllowed(threadId, request.toolName).pipe(
                Effect.provideContext(db),
              );
            }
            yield* append(request.turnId, {
              type: "approval-resolved",
              requestId,
              decision: recorded,
            });
            pending.delete(requestId);
            yield* Deferred.succeed(request.deferred, decision === "deny" ? "deny" : "allow");
            yield* settleStatus(threadId);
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

    return ApprovalGate.of({
      beginTurn,
      approve,
      respond,
      cancelAll,
      stats: () => ({ pending: pending.size, openTurns: openTurns.size }),
    });
  }),
);
