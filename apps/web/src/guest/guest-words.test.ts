import { describe, expect, test } from "vite-plus/test";
import { expiresText, messageParts, turnsOf } from "./guest-words";

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("the guest's page in words", () => {
  test.each([
    [0, "Expires in under a minute"],
    [90_000, "Expires in 1 min"],
    [23.6 * HOUR, "Expires in 23 h"],
    [47 * HOUR, "Expires in 47 h"],
    [7 * 24 * HOUR - 1, "Expires in 6 days"],
  ])("%d ms left: %s", (left, said) => expect(expiresText(1_000 + left, 1_000)).toBe(said));

  test("lines become turns; an agent that spoke first has one without a question", () => {
    expect(
      turnsOf([
        { role: "assistant", text: "hi" },
        { role: "user", text: "a" },
        { role: "assistant", text: "b" },
        { role: "assistant", text: "c" },
        { role: "user", text: "d" },
      ]),
    ).toEqual([
      { user: null, replies: ["hi"] },
      { user: "a", replies: ["b", "c"] },
      { user: "d", replies: [] },
    ]);
  });

  test("a quoted reply is drawn as a quote and its words", () => {
    expect(messageParts("> this\n\nyes")).toEqual({ label: null, quote: "this", text: "yes" });
    expect(messageParts("plain")).toEqual({ label: null, quote: null, text: "plain" });
  });
});
