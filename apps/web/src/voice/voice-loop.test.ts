import { expect, test } from "vite-plus/test";
import type { PartView, TurnView } from "@/data/thread-view";
import {
  capSpoken,
  SPOKEN_EMPTY,
  SPOKEN_REST,
  speakableMarkdown,
  speakableReply,
  turnForSent,
  voiceReplyStep,
} from "./voice-loop";

const turn = (turnId: string, userText: string, state: TurnView["state"], parts: PartView[] = []): TurnView => ({
  turnId,
  userText,
  userActor: null,
  userAttachments: [],
  state,
  error: null,
  failureReason: null,
  failureAccountId: null,
  failureResetsAt: null,
  interruptedBy: null,
  interruptActor: null,
  parts,
  usage: null,
  suggestion: null,
  agent: null,
  model: null,
  accountId: null,
});
const text = (t: string, parent?: string): PartView => ({ kind: "text", partId: t, text: t, ...(parent === undefined ? {} : { parent }) });

test("the turn that answers is the first after the last one seen that holds the words", () => {
  const turns = [turn("t1", "run the tests", "completed"), turn("t2", "Note: run the tests", "running")];
  expect(turnForSent(turns, { text: "run the tests", afterTurnId: "t1" })?.turnId).toBe("t2");
  expect(turnForSent(turns, { text: "run the tests", afterTurnId: null })?.turnId).toBe("t1");
  // The last turn seen was trimmed away: nothing is matched until it is known.
  expect(turnForSent(turns, { text: "run the tests", afterTurnId: "gone" })).toBeUndefined();
});

test("the loop waits while the turn runs, stops for an approval, and reads a completed reply", () => {
  const sent = { text: "fix it", afterTurnId: null };
  expect(voiceReplyStep([], "running", sent)).toEqual({ kind: "wait" });
  expect(voiceReplyStep([turn("t1", "fix it", "running")], "running", sent)).toEqual({ kind: "wait" });
  expect(voiceReplyStep([turn("t1", "fix it", "running")], "awaiting-approval", sent)).toEqual({ kind: "approval" });
  expect(voiceReplyStep([turn("t1", "fix it", "failed")], "idle", sent)).toEqual({ kind: "ended", state: "failed" });
  expect(voiceReplyStep([turn("t1", "fix it", "completed", [text("Fixed.")])], "idle", sent)).toEqual({
    kind: "reply",
    turnId: "t1",
    text: "Fixed.",
  });
});

test("a reply is read without code, link targets, marks or a subagent's words", () => {
  expect(speakableReply([text("I ran it."), text("sub talk", "call-1"), text("All **42** pass.")])).toBe("I ran it. All 42 pass.");
  expect(speakableReply([])).toBe(SPOKEN_EMPTY);
  const md = "## Summary\n- Changed `goal-lanes.tsx`\n- See [the spec](https://x.test/s)\n\n```ts\nconst a = 1;\n```\n| a | b |\n|---|---|\nDone";
  expect(speakableMarkdown(md)).toBe("Summary. Changed goal-lanes.tsx. See the spec. (code in the thread). Done");
});

test("a long reply stops at a sentence and points to the thread", () => {
  const long = `${"This is one sentence. ".repeat(80)}`.trim();
  const spoken = capSpoken(long, 200);
  expect(spoken.endsWith(SPOKEN_REST)).toBe(true);
  expect(spoken.length).toBeLessThanOrEqual(200 + SPOKEN_REST.length + 1);
  expect(spoken.startsWith("This is one sentence.")).toBe(true);
  expect(capSpoken("short")).toBe("short");
});
