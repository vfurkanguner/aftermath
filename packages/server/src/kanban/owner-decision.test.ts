import { expect, test } from "vite-plus/test";
import {
  asksOwnerKinds,
  completedRunPlace,
  NO_CHANGE_QUOTE_MAX,
  noChangeMessage,
  OWNER_QUESTION_MAX,
  parseOwnerQuestion,
} from "./owner-decision.js";

/*
 * AFT-565: a completed implement or fix run that asked the owner, or changed nothing, stops for
 * the owner's decision instead of going to a review that can only say "changes" on an empty diff.
 */

test("a run that asked the owner stops for the decision with the question, whatever its diff", () => {
  const question = "The card says to wait for the owner: keep the v1 API or drop it?";
  for (const noChange of [true, false, null]) {
    expect(completedRunPlace({ kind: "first", asked: question, noChange, lastMessage: "Waiting." })).toEqual({
      kind: "decision",
      message: question,
    });
  }
  expect(completedRunPlace({ kind: "fix", asked: question, noChange: false, lastMessage: null })).toEqual({ kind: "decision", message: question });
});

test("a run that changed nothing at all stops with its last message instead of going to Review", () => {
  expect(completedRunPlace({ kind: "first", asked: null, noChange: true, lastMessage: "I stopped: the card says to wait for the owner." })).toEqual({
    kind: "decision",
    message: "No change: I stopped: the card says to wait for the owner.",
  });
  expect(completedRunPlace({ kind: "continue", asked: null, noChange: true, lastMessage: null })).toEqual({
    kind: "decision",
    message: "No change: the run ended without a last message",
  });
});

test("a run with a change, or whose change could not be read, goes to Review as before", () => {
  expect(completedRunPlace({ kind: "first", asked: null, noChange: false, lastMessage: "Done." })).toEqual({ kind: "review" });
  expect(completedRunPlace({ kind: "fix", asked: null, noChange: null, lastMessage: null })).toEqual({ kind: "review" });
});

test("only implement and fix runs (and the owner's reply) stop for the owner", () => {
  expect([...asksOwnerKinds].sort()).toEqual(["continue", "first", "fix", "reply", "resume"]);
  for (const kind of ["review", "test", "setup"] as const) {
    expect(completedRunPlace({ kind, asked: "q?", noChange: true, lastMessage: null })).toEqual({ kind: "review" });
  }
});

test("the question is folded, clipped, and refused when empty", () => {
  expect(parseOwnerQuestion("  Keep\n\nthe   old schema?  ")).toBe("Keep the old schema?");
  expect(parseOwnerQuestion("   ")).toBeNull();
  expect(parseOwnerQuestion(42)).toBeNull();
  expect(parseOwnerQuestion("x".repeat(OWNER_QUESTION_MAX + 50))).toHaveLength(OWNER_QUESTION_MAX);
});

test("the no-change message quotes at most a bounded part of the last message", () => {
  const long = noChangeMessage("y".repeat(NO_CHANGE_QUOTE_MAX * 2));
  expect(long.startsWith("No change: yyy")).toBe(true);
  expect(long.endsWith("…")).toBe(true);
  expect(long.length).toBe("No change: ".length + NO_CHANGE_QUOTE_MAX);
});
