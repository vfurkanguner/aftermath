import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApproveOutcome, COMPUTER_ACCESS_TOOL, type PermissionMode, type QuestionAnswers } from "@aftermath/contracts";
import { Effect, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vite-plus/test";
import { grantedTier, grantsOf, resetComputerUse } from "../computer/grants.js";
import { computerHalted, resumeComputer } from "../computer/helper.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { physicalPath } from "../fs/physical-path.js";
import { ApprovalGate, approvalGateLayer, decide, isOutsideCwd, type TurnGate } from "./approval-gate.js";
import { threadHubLayer } from "./hub.js";

/** Computer use (card 2026-12-11): the access request always asks the owner, who grants app by app. */

let R = "";
beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "gate-computer-")));
  for (const dir of ["proj/.git", "data"]) mkdirSync(join(R, dir), { recursive: true });
});
afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});
afterEach(() => resetComputerUse());

const base = { toolName: COMPUTER_ACCESS_TOOL, input: { apps: "com.linear,com.apple.Safari" }, cwd: "/p", excluded: [] };

describe("decide", () => {
  test("asks in every mode, past the always-list, never offering Always", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(decide({ ...base, mode, alwaysAllowed: [COMPUTER_ACCESS_TOOL] })).toEqual({ kind: "ask", reason: "ask-mode", allowAlways: false });
    }
  });
  test("a card's turn and a non-owner's turn are refused unasked", () => {
    expect(decide({ ...base, mode: "auto", alwaysAllowed: [], cardTurn: true })).toEqual({ kind: "deny" });
    expect(decide({ ...base, mode: "auto", alwaysAllowed: [], forceAsk: true })).toEqual({ kind: "deny" });
    expect(decide({ ...base, mode: "auto", alwaysAllowed: [], sandboxed: true })).toEqual({ kind: "deny" });
  });
  test("the adapters' hook always routes it to the gate", () => {
    expect(isOutsideCwd("/p", COMPUTER_ACCESS_TOOL, base.input)).toBe(true);
  });
});

const OWNER: TurnGate = { sandboxed: false, forceAsk: false, cardTurn: false, writableRoots: [], forbiddenRoots: [] };
let seq = 0;

const ask = (
  mode: PermissionMode,
  answer: { readonly decision: "approve" | "deny"; readonly answers?: QuestionAnswers } | "stop",
): Promise<{ readonly result: ApproveOutcome; readonly threadId: string; readonly resolved: unknown }> => {
  const layer = approvalGateLayer.pipe(Layer.provideMerge(threadHubLayer), Layer.provideMerge(dbLayer(mkdtempSync(join(R, "data", "db-")))));
  return Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* ApprovalGate;
      const project = yield* Projects.insertOrGet({ name: "proj", path: join(R, "proj") });
      const threadId = `t-${++seq}`;
      yield* Threads.insert({ id: threadId, projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: mode, accountId: "claude-default" });
      yield* gate.beginTurn(threadId, "turn-1");
      const fiber = yield* gate
        .approve(threadId, "turn-1", { toolCallId: "c1", toolName: COMPUTER_ACCESS_TOOL, input: base.input }, OWNER)
        .pipe(Effect.forkChild);
      const sql = yield* SqlClient.SqlClient;
      const events = () => Events.after(threadId, 0, 1000).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      let requestId: string | undefined;
      for (let i = 0; i < 50 && requestId === undefined; i += 1) {
        yield* Effect.sleep("10 millis");
        requestId = (yield* events()).flatMap((e) => (e.body.type === "approval-request" ? [e.body.requestId] : []))[0];
      }
      if (answer === "stop") yield* gate.cancelAll(threadId);
      else yield* gate.respond(threadId, requestId!, answer.decision, undefined, undefined, answer.answers);
      const result = yield* Fiber.join(fiber);
      const resolved = (yield* events()).find((e) => e.body.type === "approval-resolved")?.body;
      return { result, threadId, resolved };
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

describe("the owner's answer", () => {
  test("Auto mode still asks; the ticked apps are granted, at their own tiers", async () => {
    const { result, threadId, resolved } = await ask("auto", { decision: "approve", answers: { "com.linear": "allow", "com.apple.Safari": "deny" } });
    expect(result).toBe("allow");
    expect(grantedTier(threadId, "com.linear")).toBe("full");
    expect(grantedTier(threadId, "com.apple.Safari")).toBeUndefined();
    expect(resolved).toMatchObject({ decision: "approve", answers: { "com.linear": "allow", "com.apple.Safari": "deny" } });
  });
  test("a bare approve (a notification: no tiers or per-app switches seen) grants nothing and denies", async () => {
    const { result, threadId } = await ask("ask", { decision: "approve" });
    expect(result).toBe("deny");
    expect(grantsOf(threadId)).toEqual([]);
  });
  test("deny, or no app ticked, grants nothing and denies", async () => {
    const denied = await ask("ask", { decision: "deny" });
    expect(denied.result).toBe("deny");
    expect(grantsOf(denied.threadId)).toEqual([]);
    const none = await ask("ask", { decision: "approve", answers: { "com.linear": "deny" } });
    expect(none.result).toBe("deny");
    expect(grantsOf(none.threadId)).toEqual([]);
  });
  test("Stop cancels the ask, grants nothing and halts the chat's app actions until its next turn", async () => {
    const { result, threadId } = await ask("ask", "stop");
    expect(result).toBe("deny");
    expect(grantsOf(threadId)).toEqual([]);
    expect(computerHalted(threadId)).toBe(true);
    resumeComputer(threadId);
    expect(computerHalted(threadId)).toBe(false);
  });
});
