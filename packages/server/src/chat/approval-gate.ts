import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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

/** Symlink hops allowed while resolving one path (the kernel's own limit is similar). */
const MAX_LINK_HOPS = 40;
const ENOENT = "ENOENT";

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error
    ? (error as { code: unknown }).code
    : undefined;

/**
 * Where the kernel would land `absolute`, walking it component by component the way
 * the kernel does: a symlink is followed (relative to its own directory, so a
 * dangling one still lands at its target) before any later `..` is applied. Only a
 * component that does not exist (ENOENT) is taken literally; below it nothing can be
 * a symlink. Any other failure, or too many hops, throws: the caller treats that as outside.
 */
const walk = (absolute: string, budget: { hops: number }): string => {
  const { root } = parse(absolute);
  let current = root;
  let exists = true;
  for (const part of absolute.slice(root.length).split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === PARENT) {
      // `..` out of a missing directory would climb back into existing ones, where a
      // later component may be a (dangling) symlink we would no longer follow, and a
      // tool's `mkdir -p` makes the missing part real. Fail closed: the owner decides.
      if (!exists) throw new Error("`..` after a missing component");
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!exists) {
      current = next;
      continue;
    }
    let stats: Stats;
    try {
      stats = lstatSync(next);
    } catch (error) {
      if (errorCode(error) !== ENOENT) throw error;
      exists = false;
      current = next;
      continue;
    }
    if (!stats.isSymbolicLink()) {
      current = next;
      continue;
    }
    budget.hops += 1;
    if (budget.hops > MAX_LINK_HOPS) throw new Error("too many symlink hops");
    const link = readlinkSync(next);
    current = walk(isAbsolute(link) ? link : `${current}${sep}${link}`, budget);
    try {
      lstatSync(current);
    } catch (error) {
      if (errorCode(error) !== ENOENT) throw error;
      exists = false;
    }
  }
  return current;
};

/**
 * Canonical spelling (the native realpath, so its casing matches the stored project
 * path) of a symlink-free path: the deepest existing ancestor plus the missing tail.
 */
const canonical = (path: string): string => {
  const tail: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new Error("no existing ancestor");
      tail.push(basename(current));
      current = parent;
    }
  }
};

const physical = (absolute: string): string => canonical(walk(absolute, { hops: 0 }));

const isInside = (realCwd: string, realTarget: string): boolean => {
  const rel = relative(realCwd, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel !== PARENT && !rel.startsWith(`${PARENT}${sep}`));
};

/**
 * The resolved target when it is outside `cwd`, else None. Two resolutions, and
 * outside if EITHER is outside: physical (`..` after following symlinks, as the kernel
 * does) and lexical (`..` folded first, as a tool that normalizes the path would do).
 * Throws when anything cannot be resolved.
 */
const resolveOutside = (cwd: string, target: string): Option.Option<string> => {
  const realCwd = physical(cwd);
  const raw = isAbsolute(target) ? target : `${cwd}${sep}${target}`;
  const kernel = physical(raw);
  if (!isInside(realCwd, kernel)) return Option.some(kernel);
  const lexical = physical(resolve(cwd, target));
  if (!isInside(realCwd, lexical)) return Option.some(lexical);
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
): Option.Option<string> => {
  if (blockedPath !== undefined) {
    // The agent itself flagged it: outside whatever it resolves to.
    try {
      return Option.some(physical(isAbsolute(blockedPath) ? blockedPath : `${cwd}${sep}${blockedPath}`));
    } catch {
      return Option.some(blockedPath);
    }
  }
  if (!WRITE_TOOLS.includes(toolName)) return Option.none();
  const target = writeTarget(input);
  if (typeof target !== "string" || target === "") return Option.some(UNKNOWN_PATH);
  try {
    return resolveOutside(cwd, target);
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

    return ApprovalGate.of({ beginTurn, approve, respond, cancelAll });
  }),
);
