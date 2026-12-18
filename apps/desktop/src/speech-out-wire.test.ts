import { expect, test } from "vite-plus/test";
import { MAX_SPEECH_CHARS, parseSpeak } from "./speech-out-wire.js";

test("a speak request is an id and some text", () => {
  expect(parseSpeak({ id: "u1", text: " Done. " })).toEqual({ id: "u1", text: "Done." });
  expect(parseSpeak({ id: "u1", text: "a\u0000b" })).toEqual({ id: "u1", text: "a b" });
  expect(parseSpeak({ id: "u1", text: "x".repeat(MAX_SPEECH_CHARS + 10) })?.text.length).toBe(MAX_SPEECH_CHARS);
});

test("anything else is refused", () => {
  for (const bad of [null, "text", [], { id: "u1" }, { id: "bad id", text: "x" }, { id: "u1", text: "   " }, { id: 3, text: "x" }]) {
    expect(parseSpeak(bad)).toBeNull();
  }
});
