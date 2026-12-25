import { expect, test } from "vite-plus/test";
import { MAX_SPEECH_CHARS, parseSpeak, parseVoices } from "./speech-out-wire.js";

test("a speak request is an id and some text", () => {
  expect(parseSpeak({ id: "u1", text: " Done. " })).toEqual({ id: "u1", text: "Done.", voice: "" });
  expect(parseSpeak({ id: "u1", text: "a\u0000b" })).toEqual({ id: "u1", text: "a b", voice: "" });
  expect(parseSpeak({ id: "u1", text: "x".repeat(MAX_SPEECH_CHARS + 10) })?.text.length).toBe(MAX_SPEECH_CHARS);
});

test("anything else is refused", () => {
  for (const bad of [null, "text", [], { id: "u1" }, { id: "bad id", text: "x" }, { id: "u1", text: "   " }, { id: 3, text: "x" }]) {
    expect(parseSpeak(bad)).toBeNull();
  }
});

test("the chosen voice goes along; one that is no identifier is dropped", () => {
  const voice = "com.apple.voice.compact.tr-TR.Yelda";
  expect(parseSpeak({ id: "u1", text: "x", voice })?.voice).toBe(voice);
  for (const bad of ["--voices", "a b", 3, "x".repeat(300)]) expect(parseSpeak({ id: "u1", text: "x", voice: bad })?.voice).toBe("");
});

test("the helper's voices are checked one by one", () => {
  const yelda = { id: "com.apple.voice.compact.tr-TR.Yelda", name: "Yelda", language: "tr-TR", quality: 1 };
  expect(parseVoices(JSON.stringify([yelda, { id: "--x", name: "X", language: "en" }, null]))).toEqual([yelda]);
  expect(parseVoices("not json")).toEqual([]);
  expect(parseVoices("{}")).toEqual([]);
});
