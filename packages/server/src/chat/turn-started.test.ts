import { CLAUDE_MODELS, EventBody } from "@aftermath/contracts";
import { Schema } from "effect";
import { expect, test } from "vite-plus/test";
import { turnEffort, turnStartedBody } from "./chat-service.js";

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

/** Review fix: a board column offers low…max for any provider; the turn sends only what the model takes. */
test("AFT-642: a turn hands the agent only an effort the thread's model offers", () => {
  const codex = [
    { id: "default", label: "Default" },
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["minimal", "low", "medium", "high", "xhigh"], defaultEffort: "medium" },
  ];
  // A Codex column set to Max: dropped, the run goes on at the model's default.
  expect(turnEffort(codex, "gpt-5.5", "max")).toEqual({});
  expect(turnEffort(codex, "gpt-5.5", "high")).toEqual({ effort: "high" });
  // A model with no efforts (Default here, Haiku on Claude) never gets one.
  expect(turnEffort(codex, "default", "low")).toEqual({});
  expect(turnEffort(CLAUDE_MODELS, "claude-haiku-5-5", "max")).toEqual({});
  expect(turnEffort(CLAUDE_MODELS, "claude-opus-5-5", "max")).toEqual({ effort: "max" });
  // A catalog not read yet (AFT-661): an adapter that checks the effort itself gets it as stored.
  expect(turnEffort([codex[0]!], "gpt-5.5", "high")).toEqual({});
  expect(turnEffort([codex[0]!], "gpt-5.5", "high", true)).toEqual({ effort: "high" });
  expect(turnEffort(codex, "gpt-5.5", "max", true)).toEqual({});
  expect(turnEffort(codex, "default", "low", true)).toEqual({});
  // An id the agent no longer lists, or no effort at all: none.
  expect(turnEffort(CLAUDE_MODELS, "claude-old-1", "high")).toEqual({});
  expect(turnEffort(CLAUDE_MODELS, "claude-opus-5-5", undefined)).toEqual({});
});
