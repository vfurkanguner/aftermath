import { expect, test } from "vite-plus/test";
import type { TurnView } from "@/data/thread-view";
import { turnLabel, usageRows } from "./chat-details-rows";

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: null, cacheCreationTokens: null, costUsd: 0.01, costPartial: false, durationMs: null, models: [] };
const turn = (turnId: string, userText: string, withUsage: boolean) =>
  ({ turnId, userText, usage: withUsage ? usage : null }) as unknown as TurnView;

test("a turn is labelled by its message's first words", () => {
  expect(turnLabel({ userText: "  fix   the\nbug " }, 0)).toBe("fix the bug");
  expect(turnLabel({ userText: "" }, 2)).toBe("Turn 3");
  expect(turnLabel({ userText: "x".repeat(60) }, 0)).toHaveLength(48);
});

test("the usage list holds turns with usage, newest first, capped", () => {
  const turns = [turn("a", "1", true), turn("b", "2", false), turn("c", "3", true), turn("d", "4", true)];
  expect(usageRows(turns).map((r) => [r.turn.turnId, r.index])).toEqual([
    ["d", 3],
    ["c", 2],
    ["a", 0],
  ]);
  expect(usageRows(turns, 2).map((r) => r.turn.turnId)).toEqual(["d", "c"]);
});
