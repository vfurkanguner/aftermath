import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApproveOutcome, PermissionMode } from "@aftermath/contracts";
import { Effect, Fiber, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { physicalPath } from "../fs/physical-path.js";
import { ApprovalGate, approvalGateLayer } from "./approval-gate.js";
import { ThreadHub, threadHubLayer } from "./hub.js";

/** MCP Apps (spec 2026-12-07 §3.4): a view's own tool call through the gate, outside any turn. */

let R = "";
beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "gate-app-calls-")));
  for (const dir of ["proj/.git", "data"]) mkdirSync(join(R, dir), { recursive: true });
});
afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

const TOOL = "mcp__weather__refresh";
let seq = 0;

const run = (
  mode: PermissionMode,
  opts: { readonly card?: boolean; readonly answer?: "approve" | "deny"; readonly always?: ReadonlyArray<string>; readonly turnEndsFirst?: boolean; readonly deleted?: boolean } = {},
): Promise<{ readonly result: ApproveOutcome; readonly requests: number; readonly status: string; readonly pendingTool?: ReadonlyArray<string | undefined> }> => {
  const layer = approvalGateLayer.pipe(
    Layer.provideMerge(threadHubLayer),
    Layer.provideMerge(dbLayer(mkdtempSync(join(R, "data", "db-")))),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* ApprovalGate;
      const hub = yield* ThreadHub;
      const project = yield* Projects.insertOrGet({ name: "proj", path: join(R, "proj") });
      const threadId = `t-${++seq}`;
      yield* Threads.insert({ id: threadId, projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: mode, accountId: "claude-default" });
      for (const tool of opts.always ?? []) yield* Threads.addAlwaysAllowed(threadId, tool);
      if (opts.card === true) {
        const card = yield* Cards.insert({
          id: `card-${seq}`,
          projectId: project.id,
          column: "in_progress",
          rank: "a",
          title: "Card",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: mode,
          accountId: "claude-default",
        });
        yield* Cards.setThread(card.id, threadId);
      }
      // No `beginTurn`: the view's call comes after its turn ended.
      const fiber = yield* gate
        .approveAppCall(threadId, "turn-1", { toolCallId: "app-1", toolName: TOOL, input: { city: "Oslo" } })
        .pipe(Effect.forkChild);
      const sql = yield* SqlClient.SqlClient;
      const requestsOf = () =>
        Events.after(threadId, 0, 1000).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.map((events) => events.flatMap((e) => (e.body.type === "approval-request" ? [e.body.requestId] : []))),
        );
      let requests: ReadonlyArray<string> = [];
      let pendingTool: ReadonlyArray<string | undefined> | undefined;
      if (opts.answer !== undefined || opts.deleted === true) {
        for (let i = 0; i < 50 && requests.length === 0; i += 1) {
          yield* Effect.sleep("10 millis");
          requests = yield* requestsOf();
        }
        // Another turn of the thread ends (or is interrupted) while the view's ask waits.
        // The pending request's tool, for that thread only (`/rpc-once` refuses plans and questions by it).
        pendingTool = [gate.pendingTool(threadId, requests[0]!), gate.pendingTool("other-thread", requests[0]!)];
        if (opts.turnEndsFirst === true) yield* gate.cancelAll(threadId);
        // The thread is deleted while the view's ask waits: it ends now, nobody answers it.
        if (opts.deleted === true) yield* gate.cancelAppAsks(threadId);
        else yield* gate.respond(threadId, requests[0]!, opts.answer!);
      }
      const result = yield* Fiber.join(fiber);
      requests = yield* requestsOf();
      const answered = requests[0] === undefined ? undefined : gate.pendingTool(threadId, requests[0]);
      return { result, requests: requests.length, status: hub.status(threadId), ...(pendingTool === undefined ? {} : { pendingTool: [...pendingTool, answered] }) };
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

test("Auto allows a view's call at once, asking nobody", async () => {
  expect(await run("auto")).toEqual({ result: "allow", requests: 0, status: "idle" });
});

test("an always-allowed tool goes through in ask mode", async () => {
  expect(await run("ask", { always: [TOOL] })).toMatchObject({ result: "allow", requests: 0 });
});

test("ask mode asks the owner outside any turn, and the answer decides", async () => {
  // While it waits, the gate names its tool (for its own thread only); once answered, nothing is pending.
  expect(await run("ask", { answer: "approve" })).toMatchObject({ result: "allow", requests: 1, pendingTool: [TOOL, undefined, undefined] });
  const denied = await run("ask", { answer: "deny" });
  expect(denied).toMatchObject({ result: "deny", requests: 1 });
  // An app ask never puts an idle thread into "awaiting approval".
  expect(denied.status).toBe("idle");
});

test("a card's view is refused: nobody owns the click", async () => {
  expect(await run("auto", { card: true })).toMatchObject({ result: "deny", requests: 0 });
});

test("a turn's end leaves a view's ask waiting for the owner", async () => {
  expect(await run("ask", { answer: "approve", turnEndsFirst: true })).toMatchObject({ result: "allow", requests: 1 });
});

test("deleting the thread ends a view's waiting ask at once", async () => {
  expect(await run("ask", { deleted: true })).toMatchObject({ result: "deny", requests: 1 });
});
