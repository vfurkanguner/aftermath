import { EventBody } from "@aftermath/contracts";
import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { turnStartedBody } from "./chat-service.js";

/** UI v3: `turn-started` names the account the turn ran with; stored turns without it still replay. */

const thread = { agent: "claude", model: "opus", permissionMode: "auto", accountId: "acct-2" } as const;
const decode = Schema.decodeUnknownSync(EventBody);

test("turn-started carries the thread's account", () => {
  expect(turnStartedBody(thread)).toEqual({ type: "turn-started", agent: "claude", model: "opus", permissionMode: "auto", accountId: "acct-2" });
  expect(turnStartedBody({ ...thread, accountId: "" })).not.toHaveProperty("accountId");
});

test("a turn-started written before the field decodes, and one with it round-trips", () => {
  expect(decode({ type: "turn-started", agent: "claude", model: "opus", permissionMode: "auto" })).toEqual({
    type: "turn-started",
    agent: "claude",
    model: "opus",
    permissionMode: "auto",
  });
  expect(decode(turnStartedBody(thread))).toEqual(turnStartedBody(thread));
});

test("AFT-642: turn-started records the effort the turn ran with; none without one", () => {
  expect(turnStartedBody({ ...thread, effort: "low" })).toMatchObject({ type: "turn-started", effort: "low" });
  expect(turnStartedBody(thread)).not.toHaveProperty("effort");
  expect(decode(turnStartedBody({ ...thread, effort: "low" }))).toEqual(turnStartedBody({ ...thread, effort: "low" }));
});
