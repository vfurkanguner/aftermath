import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { handleRpcOnce, parseRpcOnce, type RpcOnceDeps } from "./rpc-once.js";

const OWNER = { deviceId: "d-owner", accountId: "a-owner", name: "Owner", isOwner: true };
const PERSON = { deviceId: "d-person", accountId: "a-person", name: "Ada", isOwner: false };
const ok = { tag: "RespondToApproval", payload: { threadId: "t1", requestId: "r1", decision: "approve" } };

const deps = (calls: unknown[], granted = new Set<string>(["p1"])): RpcOnceDeps => ({
  projectOfThread: (threadId) => Effect.succeed(threadId === "t1" ? "p1" : threadId === "t2" ? "p2" : threadId === "t3" ? "p1" : undefined),
  hiddenFrom: (_accountId, threadId) => Effect.succeed(threadId === "t3"),
  granted: (_accountId, isOwner, projectId) => Effect.succeed(isOwner || granted.has(projectId)),
  pendingTool: (_threadId, requestId) => (requestId === "plan" ? "ExitPlanMode" : requestId === "question" ? "AskUserQuestion" : requestId === "gone" ? undefined : "Bash"),
  respond: (threadId, requestId, decision, actor, isOwner) =>
    requestId === "gone" ? Effect.fail({ _tag: "ApprovalNotPending" }) : Effect.sync(() => void calls.push({ threadId, requestId, decision, actor, isOwner })),
});

test("only RespondToApproval with approve or deny, and nothing else in the body", () => {
  expect(parseRpcOnce(ok)).toEqual({ threadId: "t1", requestId: "r1", decision: "approve" });
  expect(parseRpcOnce({ ...ok, payload: { ...ok.payload, decision: "deny" } })?.decision).toBe("deny");
  for (const decision of ["approve-always", "approve-folder", "cancelled", 1]) expect(parseRpcOnce({ ...ok, payload: { ...ok.payload, decision } })).toBeUndefined();
  expect(parseRpcOnce({ tag: "SendMessage", payload: ok.payload })).toBeUndefined();
  expect(parseRpcOnce({ tag: "InterruptTurn", payload: { threadId: "t1" } })).toBeUndefined();
  expect(parseRpcOnce({ ...ok, payload: { ...ok.payload, answers: {} } })).toBeUndefined();
  expect(parseRpcOnce({ ...ok, payload: { ...ok.payload, mode: "auto" } })).toBeUndefined();
  expect(parseRpcOnce({ ...ok, extra: 1 })).toBeUndefined();
  expect(parseRpcOnce({ ...ok, payload: { ...ok.payload, threadId: "" } })).toBeUndefined();
  expect(parseRpcOnce(null)).toBeUndefined();
  expect(parseRpcOnce("RespondToApproval")).toBeUndefined();
});

test("an allowed call answers the approval as the signed caller", async () => {
  const calls: unknown[] = [];
  expect(await Effect.runPromise(handleRpcOnce(deps(calls), OWNER, ok))).toEqual({ status: 200, body: { ok: true } });
  expect(calls).toEqual([{ threadId: "t1", requestId: "r1", decision: "approve", actor: { accountId: "a-owner", name: "Owner", remote: true }, isOwner: true }]);
});

test("a thread not shared with the person is NotFound; the owner answers it", async () => {
  const calls: unknown[] = [];
  const body = { ...ok, payload: { ...ok.payload, threadId: "t3" } };
  expect((await Effect.runPromise(handleRpcOnce(deps(calls), PERSON, body))).status).toBe(404);
  expect(calls).toEqual([]);
  expect((await Effect.runPromise(handleRpcOnce(deps(calls), OWNER, body))).status).toBe(200);
});

test("a refused tag is a 400; an ungranted or unknown thread is NotFound; a stale request its own tag", async () => {
  const calls: unknown[] = [];
  const run = (caller: typeof OWNER, body: unknown) => Effect.runPromise(handleRpcOnce(deps(calls), caller, body));
  expect((await run(OWNER, { ...ok, payload: { ...ok.payload, decision: "approve-always" } })).status).toBe(400);
  expect(await run(PERSON, { ...ok, payload: { ...ok.payload, threadId: "t2" } })).toEqual({ status: 404, body: { error: "NotFound" } });
  expect(await run(PERSON, { ...ok, payload: { ...ok.payload, threadId: "nope" } })).toEqual({ status: 404, body: { error: "NotFound" } });
  expect(await run(PERSON, { ...ok, payload: { ...ok.payload, requestId: "gone" } })).toEqual({ status: 409, body: { error: "ApprovalNotPending" } });
  expect((await run(PERSON, ok)).status).toBe(200);
  expect(calls).toHaveLength(1);
});

test("a plan's or a question's request is never answered here, even by the owner", async () => {
  const calls: unknown[] = [];
  const run = (requestId: string, decision: string) =>
    Effect.runPromise(handleRpcOnce(deps(calls), OWNER, { ...ok, payload: { ...ok.payload, requestId, decision } }));
  for (const requestId of ["plan", "question"]) {
    for (const decision of ["approve", "deny"]) expect(await run(requestId, decision)).toEqual({ status: 400, body: { error: "RpcOnceRefused" } });
  }
  expect(calls).toEqual([]);
  expect((await run("r1", "deny")).status).toBe(200);
});

test("a viewer (read-only grant) cannot approve from a notification: NotFound, nothing answered", async () => {
  const calls: unknown[] = [];
  const needs: string[] = [];
  const readOnly: RpcOnceDeps = {
    ...deps(calls),
    granted: (_accountId, isOwner, projectId, need) => Effect.sync(() => (needs.push(need), isOwner || (projectId === "p1" && need === "project.read"))),
  };
  expect(await Effect.runPromise(handleRpcOnce(readOnly, PERSON, ok))).toEqual({ status: 404, body: { error: "NotFound" } });
  expect(needs).toEqual(["project.write"]);
  expect(calls).toEqual([]);
});
