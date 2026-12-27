import type { SlowingWork, Thread } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { busyLine, CALM, canRunFewer, fewerCards, macBusy, nextBusy } from "./mac-busy";

const chat = (threadId: string): SlowingWork => ({ threadId, cardId: null });
const card = (cardId: string): SlowingWork => ({ threadId: null, cardId });
const thread = (id: string, over: object = {}): Thread => ({ id, agent: "claude", status: "running", parentThreadId: null, hidden: false, ...over }) as unknown as Thread;

describe("this Mac is busy", () => {
  test("it counts slow readings, and one good reading does not end it", () => {
    const a = nextBusy(CALM, [chat("a")], 0);
    const b = nextBusy(a, [chat("a"), chat("b")], 2);
    expect(b).toEqual({ slow: 2, clear: 0, work: [chat("a"), chat("b")], runs: 2 });
    const c = nextBusy(b, [], 0);
    expect(c.slow).toBe(2);
    expect(nextBusy(c, [], 0)).toEqual(CALM);
    expect(nextBusy(c, [chat("a")], 0)).toMatchObject({ slow: 3, clear: 0 });
  });

  test("only chats at work count, and those the cloud can take may go", () => {
    const busy = macBusy([chat("a"), chat("b"), chat("done")], [thread("a"), thread("b", { agent: "some-other" }), thread("done", { status: "idle" })], 0, true);
    expect(busy).toMatchObject({ agents: 2, cards: 0 });
    expect(busy?.goes.map((t) => t.id)).toEqual(["a"]);
  });

  test("with nothing to do about it, nothing is said", () => {
    expect(macBusy([chat("a")], [thread("a")], 0, false)).toBeNull();
    expect(macBusy([card("c")], [thread("r", { card: {} })], 1, true)).toBeNull();
    expect(macBusy([], [thread("a")], 0, true)).toBeNull();
  });

  test("cards: fewer at once only while more than one runs, and only when cards slow it", () => {
    // The board's own count: a review's chat has no `card`, and is a run all the same.
    const busy = macBusy([card("c")], [thread("review")], 2, false);
    expect(busy).toMatchObject({ agents: 1, cards: 1, boardRuns: 2 });
    expect(canRunFewer(busy!)).toBe(true);
    const chats = macBusy([chat("a")], [thread("a")], 2, true);
    expect(canRunFewer(chats!)).toBe(false);
  });

  test("the board's limit goes one below what runs, never up and never under one", () => {
    expect(fewerCards(3, 5)).toBe(2);
    expect(fewerCards(4, 2)).toBe(1);
    expect(fewerCards(2, 1)).toBe(1);
  });

  test("the line says what can move, the price only when asked for, or why nothing can", () => {
    const line = (over: Partial<Parameters<typeof busyLine>[0]>) => busyLine({ agents: 3, goes: 3, simulator: 0, cards: 0, away: false, from: null, ...over });
    expect(line({})).toBe("Move them to Aftermath Cloud");
    expect(line({ from: "From $20 a month" })).toBe("Move them to Aftermath Cloud, from $20 a month");
    expect(line({ agents: 1, goes: 1 })).toBe("Move it to Aftermath Cloud");
    expect(line({ goes: 1 })).toBe("1 of them can move to Aftermath Cloud");
    expect(line({ goes: 0, simulator: 3 })).toBe("They use the simulator, so they stay on this Mac");
    expect(line({ goes: 0, cards: 3 })).toBe("The board runs them on this Mac");
    expect(line({ goes: 0, cards: 1, simulator: 2 })).toBe("They have to stay on this Mac");
    expect(line({ goes: 0, simulator: 1 })).toBe("They have to stay on this Mac");
    expect(line({ goes: 0, simulator: 1, away: true })).toBe("Aftermath Cloud can't take them right now");
  });
});
