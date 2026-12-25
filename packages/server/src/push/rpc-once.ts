import { type Actor, PLAN_TOOL, type ProjectPermission, projectPermissionFor, QUESTION_TOOL, RPC_ONCE_DECISIONS, RPC_ONCE_REFUSED, RPC_ONCE_TAGS } from "@aftermath/contracts";
import { Effect } from "effect";
import type { RemoteCaller } from "../remote/signing.js";

/*
 * `POST /rpc-once` (iPhone spec §6.4, §8): a notification's Approve or Deny, as one signed unary RPC
 * over plain HTTP. The LAN guard has already verified the signature and bound the caller; this
 * reads `{ tag, payload }` and serves the allow-list only — `RespondToApproval` with `approve` or
 * `deny` of a tool's request (never a question's or a plan's), never approve-always, answers, a plan
 * mode or feedback — through the same project grant
 * the RPC's access class (`project`, resolver `approval`) applies. An ungranted or unknown thread
 * answers `NotFound`, exactly as the RPC would.
 */

export type RpcOnceAnswer = { readonly status: 200; readonly body: { readonly ok: true } } | { readonly status: 400 | 404 | 409; readonly body: { readonly error: string } };

export interface RpcOnceDeps {
  /** The thread's project; undefined for no such thread. */
  readonly projectOfThread: (threadId: string) => Effect.Effect<string | undefined>;
  /** A thread not shared with the account is a missing one to it. */
  readonly hiddenFrom: (accountId: string, threadId: string) => Effect.Effect<boolean>;
  /** Is `projectId` granted to the account for `need` (Cloud 4: approving needs what `RespondToApproval` needs)? */
  readonly granted: (accountId: string, isOwner: boolean, projectId: string, need: ProjectPermission) => Effect.Effect<boolean>;
  /** The tool the thread's pending request asks about; undefined when none is pending. */
  readonly pendingTool: (threadId: string, requestId: string) => string | undefined;
  readonly respond: (
    threadId: string,
    requestId: string,
    decision: (typeof RPC_ONCE_DECISIONS)[number],
    actor: Actor,
    actorIsOwner: boolean,
  ) => Effect.Effect<void, { readonly _tag: string }>;
}

const ID_MAX = 200;
/** Requests a notification never answers (the phone opens them instead). */
const ASKS_TOOLS: readonly string[] = [QUESTION_TOOL, PLAN_TOOL];
const refused = (): RpcOnceAnswer => ({ status: 400, body: { error: RPC_ONCE_REFUSED } });
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX;

/** Parses and checks the body; the request fields allowed are exactly `threadId`, `requestId`, `decision`. */
export const parseRpcOnce = (raw: unknown) => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { tag, payload, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  if (!(RPC_ONCE_TAGS as readonly unknown[]).includes(tag)) return undefined;
  if (typeof payload !== "object" || payload === null) return undefined;
  const { threadId, requestId, decision, ...extra } = payload as Record<string, unknown>;
  if (Object.keys(extra).length > 0) return undefined;
  if (!isId(threadId) || !isId(requestId)) return undefined;
  if (!(RPC_ONCE_DECISIONS as readonly unknown[]).includes(decision)) return undefined;
  return { threadId, requestId, decision: decision as (typeof RPC_ONCE_DECISIONS)[number] };
};

export const handleRpcOnce = (deps: RpcOnceDeps, caller: RemoteCaller, raw: unknown): Effect.Effect<RpcOnceAnswer> =>
  Effect.gen(function* () {
    const call = parseRpcOnce(raw);
    if (call === undefined) return refused();
    const notFound: RpcOnceAnswer = { status: 404, body: { error: "NotFound" } };
    const projectId = yield* deps.projectOfThread(call.threadId);
    if (projectId === undefined) return notFound;
    if (!caller.isOwner && (yield* deps.hiddenFrom(caller.accountId, call.threadId))) return notFound;
    // The same permission the RPC needs over the socket (a viewer reads the chat, never approves).
    if (!caller.isOwner && !(yield* deps.granted(caller.accountId, false, projectId, projectPermissionFor("RespondToApproval")))) return notFound;
    // A question or a plan needs more than yes/no: its notification offers no buttons, and the
    // server holds to that itself (an approved plan would switch the mode with no review).
    if (ASKS_TOOLS.includes(deps.pendingTool(call.threadId, call.requestId) ?? "")) return refused();
    const actor: Actor = { accountId: caller.accountId, name: caller.name, remote: true };
    return yield* deps.respond(call.threadId, call.requestId, call.decision, actor, caller.isOwner === true).pipe(
      Effect.as<RpcOnceAnswer>({ status: 200, body: { ok: true } }),
      Effect.catch((e) => Effect.succeed<RpcOnceAnswer>({ status: 409, body: { error: e._tag } })),
    );
  }).pipe(Effect.catchDefect(() => Effect.succeed<RpcOnceAnswer>({ status: 400, body: { error: "DbError" } })));
