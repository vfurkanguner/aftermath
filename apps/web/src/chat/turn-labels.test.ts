import { describe, expect, test } from "vite-plus/test";
import type { TurnView } from "@/data/thread-view";
import { turnLabels } from "./turn-labels";

const turn = (agent: TurnView["agent"], model: string | null, accountId: string | null): TurnView => ({
  turnId: `t-${Math.random()}`,
  userText: "hi",
  userActor: null,
  userAttachments: [],
  state: "completed",
  error: null,
  failureReason: null,
  failureAccountId: null,
  failureResetsAt: null,
  interruptedBy: null,
  interruptActor: null,
  suggestion: null,
  parts: [],
  usage: null,
  agent,
  model,
  accountId,
});

describe("turnLabels (UI v3 thread labels)", () => {
  test("the first turn names neither: the header and composer already do", () => {
    expect(turnLabels([turn("claude", "opus", "a1")], 0)).toEqual({ agent: false, account: false });
  });

  test("the agent label shows only when the agent or model changes", () => {
    const turns = [turn("claude", "opus", null), turn("claude", "opus", null), turn("claude", "sonnet", null), turn("codex", "sonnet", null)];
    expect(turns.map((_, i) => turnLabels(turns, i).agent)).toEqual([false, false, true, true]);
  });

  test("the account label shows only when a known account changes", () => {
    const turns = [turn("claude", "opus", "a1"), turn("claude", "opus", null), turn("claude", "opus", "a1"), turn("claude", "opus", "a2")];
    expect(turns.map((_, i) => turnLabels(turns, i).account)).toEqual([false, false, false, true]);
  });

  test("a turn whose start has not arrived is skipped when looking back", () => {
    const turns = [turn("claude", "opus", null), turn(null, null, null), turn("claude", "opus", null)];
    expect(turnLabels(turns, 2).agent).toBe(false);
    expect(turnLabels(turns, 1).agent).toBe(false);
  });
});
