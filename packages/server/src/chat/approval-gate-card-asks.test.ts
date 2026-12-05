import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApproveOutcome, PLAN_TOOL, QUESTION_TOOL, type ToolAsk } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { physicalPath } from "../fs/physical-path.js";
import { ApprovalGate, CARD_QUESTION_DENY_MESSAGE, approvalGateLayer, type TurnGate } from "./approval-gate.js";
import { threadHubLayer } from "./hub.js";

/**
 * C1 §6, through the gate itself: a card turn's question and plan are answered at once (no request
 * is opened, nothing waits), and an auto-approved plan lands on the card's activity.
 */

let R = "";
beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "gate-card-asks-")));
  for (const dir of ["proj/.git", "data"]) mkdirSync(join(R, dir), { recursive: true });
});
afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

const CARD: TurnGate = { sandboxed: false, forceAsk: false, cardTurn: true, writableRoots: [], forbiddenRoots: [] };

let seq = 0;
const run = (
  ask: Omit<ToolAsk, "toolCallId">,
  opts: { readonly breakActivity?: boolean } = {},
): Promise<{ readonly result: ApproveOutcome; readonly requests: number; readonly activity: ReadonlyArray<string> }> => {
  const layer = approvalGateLayer.pipe(
    Layer.provideMerge(threadHubLayer),
    Layer.provideMerge(dbLayer(mkdtempSync(join(R, "data", "db-")))),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* ApprovalGate;
      const project = yield* Projects.insertOrGet({ name: "proj", path: join(R, "proj") });
      const threadId = `t-${++seq}`;
      yield* Threads.insert({ id: threadId, projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      const card = yield* Cards.insert({
        id: `card-${seq}`,
        projectId: project.id,
        column: "in_progress",
        rank: "a",
        title: "Card",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Cards.setThread(card.id, threadId);
      yield* gate.beginTurn(threadId, "turn-1");
      const sql = yield* SqlClient.SqlClient;
      // The activity write fails (its table is gone); restored before reading it back.
      if (opts.breakActivity === true) yield* sql`ALTER TABLE card_activity RENAME TO card_activity_gone`;
      // No answer is ever given: a request would hang the test (it times out).
      const result = yield* gate.approve(threadId, "turn-1", { toolCallId: "c-1", ...ask }, { ...CARD, projectRoot: join(R, "proj") });
      if (opts.breakActivity === true) yield* sql`ALTER TABLE card_activity_gone RENAME TO card_activity`;
      const events = yield* Events.after(threadId, 0, 1000).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const activity = yield* CardActivity.list(card.id, 10);
      return {
        result,
        requests: events.filter((e) => e.body.type === "approval-request").length,
        activity: activity.map((a) => a.text),
      };
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

test("a card turn's question is denied with the message, without waiting", async () => {
  const out = await run({ toolName: QUESTION_TOOL, input: { questions: [] } });
  expect(out).toEqual({ result: { denyMessage: CARD_QUESTION_DENY_MESSAGE }, requests: 0, activity: [] });
});

test("a card turn's plan is approved at once and recorded on the card's activity", async () => {
  const out = await run({ toolName: PLAN_TOOL, input: { plan: "1. Write the test\n2. Make it pass" } });
  expect(out).toEqual({
    result: "allow",
    requests: 0,
    activity: ["Plan approved automatically: 1. Write the test 2. Make it pass"],
  });
});

test("a card turn's plan is still approved when its activity line cannot be written", async () => {
  const out = await run({ toolName: PLAN_TOOL, input: { plan: "1. Ship it" } }, { breakActivity: true });
  expect(out).toEqual({ result: "allow", requests: 0, activity: [] });
});
