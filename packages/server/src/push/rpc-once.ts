import {
  type Actor,
  LIVE_TOKEN_PATTERN,
  PLAN_TOOL,
  type ProjectPermission,
  projectPermissionFor,
  QUESTION_TOOL,
  type QuestionAnswers,
  RPC_ONCE_DECISIONS,
  RPC_ONCE_REFUSED,
  SCHEDULE_CONTINUE_TEXT,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { LiveChange } from "../db/push-live.js";
import type { RemoteCaller } from "../remote/signing.js";
import { singleQuestion } from "./glance.js";

/*
 * `POST /rpc-once` (iPhone spec §6.4, §8): what a notification's and a Live Activity's buttons do, as
 * one signed unary RPC over plain HTTP. The LAN guard has already verified the signature and bound the
 * caller; this reads `{ tag, payload }` and serves the allow-list only, each through the project grant
 * its RPC over the socket needs. An ungranted or unknown thread answers `NotFound`, exactly as the RPC
 * would.
 *
 * - `RespondToApproval`: `approve` or `deny` of a tool's request, never a question's or a plan's, never
 *   approve-always, answers, a plan mode or feedback;
 * - `AnswerQuestion`: one of the answers the agent itself offered, by its place, for a request that asks
 *   a single question;
 * - `InterruptTurn`: stops the thread's turn;
 * - `TryAgain`: goes on after the failed turn it names, if that is still where the thread stands;
 * - `SetLiveActivity`: the caller's own Live Activity token.
 */

export type RpcOnceAnswer = { readonly status: 200; readonly body: { readonly ok: true } } | { readonly status: 400 | 404 | 409; readonly body: { readonly error: string } };

type Refusal = { readonly _tag: string };

export interface RpcOnceDeps {
  /** The thread's project; undefined for no such thread. */
  readonly projectOfThread: (threadId: string) => Effect.Effect<string | undefined>;
  /** A thread not shared with the account is a missing one to it. */
  readonly hiddenFrom: (accountId: string, threadId: string) => Effect.Effect<boolean>;
  /** Is `projectId` granted to the account for `need` (Cloud 4: approving needs what `RespondToApproval` needs)? */
  readonly granted: (accountId: string, isOwner: boolean, projectId: string, need: ProjectPermission) => Effect.Effect<boolean>;
  /** The tool the thread's pending request asks about; undefined when none is pending. */
  readonly pendingTool: (threadId: string, requestId: string) => string | undefined;
  /** What that request asks with; undefined when none is pending. */
  readonly pendingInput: (threadId: string, requestId: string) => unknown;
  readonly respond: (
    threadId: string,
    requestId: string,
    decision: (typeof RPC_ONCE_DECISIONS)[number],
    actor: Actor,
    actorIsOwner: boolean,
    answers?: QuestionAnswers,
  ) => Effect.Effect<void, Refusal>;
  readonly interrupt: (threadId: string, actor: Actor) => Effect.Effect<unknown>;
  /** The turn the thread stands at failed, and it is this one. */
  readonly failedAt: (threadId: string, turnId: string) => boolean;
  readonly send: (threadId: string, text: string, actor: Actor, actorIsOwner: boolean) => Effect.Effect<unknown, Refusal>;
  readonly setLive: (deviceId: string, change: LiveChange) => Effect.Effect<void>;
}

export type RpcOnceCall =
  | { readonly tag: "RespondToApproval"; readonly threadId: string; readonly requestId: string; readonly decision: (typeof RPC_ONCE_DECISIONS)[number] }
  | { readonly tag: "AnswerQuestion"; readonly threadId: string; readonly requestId: string; readonly choice: number }
  | { readonly tag: "InterruptTurn"; readonly threadId: string }
  | { readonly tag: "TryAgain"; readonly threadId: string; readonly turnId: string }
  | { readonly tag: "SetLiveActivity"; readonly startToken?: string; readonly token?: string | null };

const ID_MAX = 200;
const CHOICE_MAX = 20;
/** Requests a yes or no never answers (the phone opens them, or offers their answers). */
const ASKS_TOOLS: readonly string[] = [QUESTION_TOOL, PLAN_TOOL];
const refused = (): RpcOnceAnswer => ({ status: 400, body: { error: RPC_ONCE_REFUSED } });
const conflict = (error: string): RpcOnceAnswer => ({ status: 409, body: { error } });
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX;
const isToken = (v: unknown): v is string => typeof v === "string" && LIVE_TOKEN_PATTERN.test(v);

/** Parses and checks the body; a field its tag does not know refuses it. */
export const parseRpcOnce = (raw: unknown): RpcOnceCall | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { tag, payload, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof payload !== "object" || payload === null) return undefined;
  const fields = payload as Record<string, unknown>;
  const only = (...known: string[]) => Object.keys(fields).every((k) => known.includes(k));
  const { threadId, requestId, decision, choice, turnId, startToken, token } = fields;
  if (tag === "SetLiveActivity") {
    if (!only("startToken", "token") || Object.keys(fields).length === 0) return undefined;
    if ((startToken !== undefined && !isToken(startToken)) || (token !== undefined && token !== null && !isToken(token))) return undefined;
    return { tag, ...(startToken === undefined ? {} : { startToken }), ...(token === undefined ? {} : { token }) };
  }
  if (!isId(threadId)) return undefined;
  switch (tag) {
    case "RespondToApproval":
      return only("threadId", "requestId", "decision") && isId(requestId) && (RPC_ONCE_DECISIONS as readonly unknown[]).includes(decision)
        ? { tag, threadId, requestId, decision: decision as (typeof RPC_ONCE_DECISIONS)[number] }
        : undefined;
    case "AnswerQuestion":
      return only("threadId", "requestId", "choice") && isId(requestId) && Number.isInteger(choice) && (choice as number) >= 0 && (choice as number) < CHOICE_MAX
        ? { tag, threadId, requestId, choice: choice as number }
        : undefined;
    case "InterruptTurn":
      return only("threadId") ? { tag, threadId } : undefined;
    case "TryAgain":
      return only("threadId", "turnId") && isId(turnId) ? { tag, threadId, turnId } : undefined;
    default:
      return undefined;
  }
};

/** The RPC over the socket whose permission each one needs. */
const NEEDS = { RespondToApproval: "RespondToApproval", AnswerQuestion: "RespondToApproval", InterruptTurn: "InterruptTurn", TryAgain: "SendMessage" } as const;

export const handleRpcOnce = (deps: RpcOnceDeps, caller: RemoteCaller, raw: unknown): Effect.Effect<RpcOnceAnswer> =>
  Effect.gen(function* () {
    const call = parseRpcOnce(raw);
    if (call === undefined) return refused();
    const ok: RpcOnceAnswer = { status: 200, body: { ok: true } };
    if (call.tag === "SetLiveActivity") {
      yield* deps.setLive(caller.deviceId, call);
      return ok;
    }
    const notFound: RpcOnceAnswer = { status: 404, body: { error: "NotFound" } };
    const projectId = yield* deps.projectOfThread(call.threadId);
    if (projectId === undefined) return notFound;
    if (!caller.isOwner && (yield* deps.hiddenFrom(caller.accountId, call.threadId))) return notFound;
    // The same permission the RPC needs over the socket (a viewer reads the chat, never approves).
    if (!caller.isOwner && !(yield* deps.granted(caller.accountId, false, projectId, projectPermissionFor(NEEDS[call.tag])))) return notFound;
    const actor: Actor = { accountId: caller.accountId, name: caller.name, remote: true };
    const isOwner = caller.isOwner === true;
    const settle = (done: Effect.Effect<unknown, Refusal>) =>
      done.pipe(
        Effect.as(ok),
        Effect.catch((e) => Effect.succeed(conflict(e._tag))),
      );
    switch (call.tag) {
      case "RespondToApproval":
        // A question or a plan needs more than yes/no: its notification offers no buttons, and the
        // server holds to that itself (an approved plan would switch the mode with no review).
        if (ASKS_TOOLS.includes(deps.pendingTool(call.threadId, call.requestId) ?? "")) return refused();
        return yield* settle(deps.respond(call.threadId, call.requestId, call.decision, actor, isOwner));
      case "AnswerQuestion": {
        const tool = deps.pendingTool(call.threadId, call.requestId);
        if (tool === undefined) return conflict("ApprovalNotPending");
        const asked = singleQuestion(tool, deps.pendingInput(call.threadId, call.requestId));
        const label = asked?.labels[call.choice];
        if (asked === null || label === undefined) return refused();
        return yield* settle(deps.respond(call.threadId, call.requestId, "approve", actor, isOwner, { [asked.question]: label }));
      }
      case "InterruptTurn":
        return yield* settle(deps.interrupt(call.threadId, actor));
      case "TryAgain":
        // Pressed twice, or gone on since from elsewhere: nothing is sent.
        if (!deps.failedAt(call.threadId, call.turnId)) return conflict("ThreadBusy");
        return yield* settle(deps.send(call.threadId, SCHEDULE_CONTINUE_TEXT, actor, isOwner));
    }
  }).pipe(Effect.catchDefect(() => Effect.succeed<RpcOnceAnswer>({ status: 400, body: { error: "DbError" } })));
