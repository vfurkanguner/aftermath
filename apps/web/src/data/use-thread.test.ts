import type { ThreadEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

/*
 * The thread-view caches (bug 2026-12-15: going from the Board to a huge chat showed ~1 s of blank
 * screen). A hidden huge chat used to be let go at once (over `HIDDEN_VIEWS_MAX_BYTES` by itself)
 * and replayed from the start on re-show; it now keeps its view while it is the most recently
 * hidden tab, is trimmed to its tail rather than emptied past the budget, and a tail is rebuilt to
 * the whole thread behind itself.
 */

/** The server's persisted events per thread; each `SubscribeThread` replays those after `afterSeq`. */
const server = new Map<string, ThreadEvent[]>();
const subscribes: Array<{ threadId: string; afterSeq: number }> = [];

vi.mock("./connection", () => ({
  onConnected: (run: (client: unknown) => Effect.Effect<unknown, unknown>) => {
    const client = {
      SubscribeThread: ({ threadId, afterSeq }: { threadId: string; afterSeq: number }) => {
        subscribes.push({ threadId, afterSeq });
        return Stream.fromIterable((server.get(threadId) ?? []).filter((e) => e.seq > afterSeq));
      },
    };
    const fiber = Effect.runFork(run(client));
    return () => {
      fiber.interruptUnsafe();
    };
  },
}));

const mod = await import("./use-thread");
const { emptyThreadView, foldEvents } = await import("./thread-view");
const { lease, threadDiagnostics, turnCount, tailSnapshot, budgetPlan, TAIL_TURNS, TAIL_TOOL_OUTPUT_CHARS } = mod;

/** A thread of `turns` turns, each with a `replyChars`-long reply and one tool output of `toolChars`. */
const seed = (threadId: string, turns: number, replyChars: number, toolChars = 0): void => {
  const events: ThreadEvent[] = [];
  let seq = 0;
  const at = new Date(0).toISOString();
  const put = (turnId: string, body: ThreadEvent["body"]): void => {
    events.push({ threadId, seq: ++seq, turnId, at, body });
  };
  for (let n = 1; n <= turns; n++) {
    const turnId = `${threadId}-t${n}`;
    put(turnId, { type: "user-message", text: `turn ${n}` } as ThreadEvent["body"]);
    put(turnId, { type: "text-delta", partId: `${turnId}-p`, text: "x".repeat(replyChars) } as ThreadEvent["body"]);
    if (toolChars > 0) {
      put(turnId, { type: "tool-call", toolCallId: `${turnId}-c`, name: "Bash", input: {} } as ThreadEvent["body"]);
      put(turnId, {
        type: "tool-result",
        toolCallId: `${turnId}-c`,
        output: "o".repeat(toolChars),
        isError: false,
      } as ThreadEvent["body"]);
    }
    put(turnId, { type: "turn-completed" } as ThreadEvent["body"]);
  }
  server.set(threadId, events);
};

/** Lets the fake streams run and the frame-batched notify flush. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const open: Array<{ close: () => void }> = [];
const leaseOf = (threadId: string) => {
  const l = lease(threadId, () => undefined);
  open.push(l);
  return l;
};

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
});
afterEach(async () => {
  for (const l of open.splice(0)) l.close();
  await settle();
  server.clear();
  subscribes.length = 0;
  vi.unstubAllGlobals();
});

describe("a hidden huge thread (Board ↔ thread)", () => {
  // 2,000 turns of 3,000 characters: about 12 MB as UTF-16, over the 8 MB hidden budget alone.
  test("keeps its whole view while it is the most recently hidden tab", async () => {
    seed("huge", 2_000, 3_000);
    const chat = leaseOf("huge");
    chat.setLive(true);
    await settle();
    expect(turnCount("huge")).toBe(2_000);

    chat.setLive(false); // the Board tab is shown
    await settle();
    const hidden = threadDiagnostics();
    expect(hidden.hiddenDropped).toBe(0);
    expect(hidden.hiddenTrimmed).toBe(0);
    expect(turnCount("huge")).toBe(2_000);

    const before = subscribes.length;
    chat.setLive(true); // back to the chat: nothing to replay from the start
    await settle();
    expect(turnCount("huge")).toBe(2_000);
    expect(subscribes.slice(before).every((s) => s.afterSeq > 0)).toBe(true);
  });

  test("past the budget it is trimmed to its tail, then rebuilt behind it on re-show", async () => {
    seed("huge", 2_000, 3_000);
    seed("other", 3, 10);
    const chat = leaseOf("huge");
    chat.setLive(true);
    await settle();
    chat.setLive(false);
    // Another chat hidden after it: the huge one is no longer the newest hidden tab.
    const other = leaseOf("other");
    other.setLive(true);
    await settle();
    other.setLive(false);
    await settle();

    const d = threadDiagnostics();
    expect(d.hiddenDropped).toBe(0);
    expect(d.hiddenTrimmed).toBe(1);
    expect(d.hiddenBytes).toBeLessThanOrEqual(mod.HIDDEN_VIEWS_MAX_BYTES);
    // The tail is what paints at once: the newest turns, and the count still means the whole thread.
    expect(turnCount("huge")).toBe(2_000);

    chat.setLive(true);
    await settle();
    expect(subscribes.at(-1)).toEqual({ threadId: "huge", afterSeq: 0 });
    expect(threadDiagnostics().hiddenTrimmed).toBe(0);
    expect(turnCount("huge")).toBe(2_000);
  });
});

describe("tailSnapshot", () => {
  test("keeps the newest turns and cuts long tool outputs", () => {
    seed("t", TAIL_TURNS + 30, 10, TAIL_TOOL_OUTPUT_CHARS * 3);
    const full = foldEvents(emptyThreadView, server.get("t")!);
    const tail = tailSnapshot(full);
    expect(tail.lastSeq).toBe(full.lastSeq);
    expect(tail.turns).toHaveLength(TAIL_TURNS);
    expect(tail.turns.at(-1)!.turnId).toBe(full.turns.at(-1)!.turnId);
    expect(tail.turns[0]!.turnId).toBe(full.turns[30]!.turnId);
    const tool = tail.turns[0]!.parts.find((p) => p.kind === "tool");
    expect(tool?.kind === "tool" && tool.output!.length).toBeLessThanOrEqual(TAIL_TOOL_OUTPUT_CHARS + 2);
    expect(mod.viewBytes(tail)).toBeLessThan(mod.viewBytes(full));
  });

  test("keeps an older turn whose approval still waits for the owner", () => {
    seed("t-approval", TAIL_TURNS + 30, 1, 10);
    const full = foldEvents(emptyThreadView, server.get("t-approval")!);
    const old = full.turns[5]!;
    const approval = { kind: "approval", requestId: "r1", decision: null, app: false } as unknown as (typeof old.parts)[number];
    const turns = full.turns.map((t, i) => (i === 5 ? { ...old, state: "running" as const, parts: [...old.parts, approval] } : t));
    const tail = tailSnapshot({ ...full, turns });
    expect(tail.turns).toHaveLength(TAIL_TURNS + 1);
    expect(tail.turns[0]!.turnId).toBe(old.turnId);
    expect(tail.turns[1]!.turnId).toBe(full.turns[30]!.turnId);
  });

  test("returns the same view when there is nothing to cut", () => {
    const view = { lastSeq: 3, turns: [], sessionId: null };
    expect(tailSnapshot(view)).toBe(view);
  });
});

describe("budgetPlan", () => {
  const item = (bytes: number, tail = bytes) => ({ bytes, tailBytes: () => tail });

  test("keeps everything under the budget", () => {
    expect(budgetPlan([item(3), item(4)], 10)).toEqual(["keep", "keep"]);
  });

  test("trims the least recent first, before dropping anything", () => {
    expect(budgetPlan([item(8, 1), item(4, 1), item(3, 1)], 10)).toEqual(["trim", "keep", "keep"]);
  });

  test("one huge view costs its own tail, not every other view", () => {
    expect(budgetPlan([item(2), item(50, 2), item(2)], 10)).toEqual(["keep", "trim", "keep"]);
  });

  test("drops the least recent only when the tails still overrun the budget", () => {
    expect(budgetPlan([item(6, 6), item(6, 6)], 10)).toEqual(["drop", "keep"]);
  });

  test("drops beyond the count first", () => {
    expect(budgetPlan([item(1), item(1), item(1)], 100, 2)).toEqual(["drop", "keep", "keep"]);
  });
});
