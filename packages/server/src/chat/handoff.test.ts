import { HANDOFF_HEADING, HANDOFF_USER_MARKER, type EventBody } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { buildHandoff, handoffTurnsFromEvents, readThread, withHandoff } from "./handoff.js";

/** A stored turn as the event log holds it: the user's message, the reply streamed in chunks. */
const turn = (n: number, user: string, reply: string): Array<{ turnId: string; body: EventBody }> => {
  const turnId = `t${n}`;
  return [
    { turnId, body: { type: "user-message", text: user } },
    { turnId, body: { type: "turn-started", agent: "claude", model: "claude-opus-5-5", permissionMode: "auto" } },
    { turnId, body: { type: "text-delta", text: reply.slice(0, 5), partId: "p" } },
    { turnId, body: { type: "text-delta", text: reply.slice(5), partId: "p" } },
    { turnId, body: { type: "turn-completed" } },
  ];
};

const thirtyTurns = [
  ...turn(1, "Remember this: the deploy key lives in vault path secret/aurora.", "Noted: secret/aurora."),
  ...Array.from({ length: 29 }, (_, i) => turn(i + 2, `question ${i + 2}`, `answer number ${i + 2}`)).flat(),
];

const from = { agent: "claude", agentLabel: "Claude", modelLabel: "Opus 5.5" } as const;
const to = { agent: "codex", agentLabel: "Codex", modelLabel: "GPT-5.5" } as const;

test("a Claude chat handed to Codex carries a fact said 30 turns earlier, and the last turns verbatim", () => {
  const turns = handoffTurnsFromEvents(thirtyTurns);
  expect(turns).toHaveLength(30);
  const h = buildHandoff({ turns, from, to, budgetChars: 8_000 });
  expect(h.text.startsWith(HANDOFF_HEADING)).toBe(true);
  // The early turn is in the summary of the older turns...
  expect(h.summarizedTurns).toBeGreaterThan(0);
  expect(h.summary).toContain("secret/aurora");
  expect(h.text).toContain("secret/aurora");
  // ...and the last turn is there word for word (the reply joined from its chunks).
  expect(h.text).toContain("question 30");
  expect(h.text).toContain("answer number 30");
  expect(h.recentTurns + h.summarizedTurns).toBe(30);
});

test("the handoff stays within its budget however long the chat", () => {
  const long = Array.from({ length: 200 }, (_, i) => turn(i, `q${i} ${"x".repeat(400)}`, `a${i} ${"y".repeat(2_000)}`)).flat();
  const h = buildHandoff({ turns: handoffTurnsFromEvents(long), from, to, budgetChars: 6_000 });
  expect(h.text.length).toBeLessThanOrEqual(6_000);
  expect(h.text).toContain("a199");
});

test("the user's message follows the handoff; a slash command defers it to the next message", () => {
  expect(withHandoff("Context handoff (Claude → Codex)\nstuff", "what next?")).toBe(
    `Context handoff (Claude → Codex)\nstuff\n\n${HANDOFF_USER_MARKER}\nwhat next?`,
  );
  expect(withHandoff("Context handoff\nstuff", "/review")).toBeNull();
});

test("thread_read lists the chat's turns and pages one turn's text", () => {
  const turns = handoffTurnsFromEvents(thirtyTurns);
  const list = readThread(turns, {});
  expect(list.text).toContain("30 turns.");
  expect(list.text).toContain("Turn 1: Remember this: the deploy key lives in vault path secret/aurora.");
  const one = readThread(turns, { turn: 1 });
  expect(one.text).toContain("Noted: secret/aurora.");
  const long = readThread([{ user: "q", reply: "z".repeat(10_000) }], { turn: 1 });
  expect(long.text).toContain("call again with turn 1, offset 8000");
  expect(readThread([{ user: "q", reply: "z".repeat(10_000) }], { turn: 1, offset: 8000 }).text).not.toContain("More follows");
  expect(readThread(turns, { turn: 31 }).isError).toBe(true);
});
