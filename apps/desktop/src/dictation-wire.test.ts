import { describe, expect, test } from "vite-plus/test";
import { audioLine, MAX_AUDIO_BYTES, parseAudio, parseHelperLine, parseId, parseStart, startLine } from "./dictation-wire.js";

describe("renderer payloads", () => {
  test("start: id, locale and words checked and cleaned", () => {
    expect(parseStart({ id: "abc-1", locale: "tr-TR", words: [" Aftermath ", "", 3, "x".repeat(65)] })).toEqual({
      id: "abc-1",
      locale: "tr-TR",
      words: ["Aftermath"],
      engine: "apple",
    });
    expect(parseStart({ id: "abc" })).toEqual({ id: "abc", locale: "", words: [], engine: "apple" });
    expect(parseStart({ id: "abc", engine: "whisper" })?.engine).toBe("whisper");
    expect(parseStart({ id: "abc", engine: "/tmp/model" })?.engine).toBe("apple");
    expect(parseStart({ id: "a b" })).toBeNull();
    expect(parseStart({ id: "abc", locale: "../../etc" })).toBeNull();
    expect(parseStart({ id: "abc", words: "Aftermath" })).toBeNull();
    expect(parseStart(null)).toBeNull();
    expect(parseStart({ id: "x".repeat(65) })).toBeNull();
  });

  test("audio: whole Int16 samples in a Uint8Array, within the size cap", () => {
    expect(parseAudio({ id: "a", pcm: new Uint8Array(3200) })?.pcm.byteLength).toBe(3200);
    expect(parseAudio({ id: "a", pcm: new Uint8Array(3) })).toBeNull();
    expect(parseAudio({ id: "a", pcm: new Uint8Array(0) })).toBeNull();
    expect(parseAudio({ id: "a", pcm: new Uint8Array(MAX_AUDIO_BYTES + 2) })).toBeNull();
    expect(parseAudio({ id: "a", pcm: [1, 2] })).toBeNull();
  });

  test("stop/cancel: an id only", () => {
    expect(parseId({ id: "a1" })).toBe("a1");
    expect(parseId({ id: 1 })).toBeNull();
  });
});

describe("helper lines", () => {
  test("ready, available or not", () => {
    expect(parseHelperLine('{"type":"ready","available":true,"locales":["en-US",1],"installed":[]}')).toEqual({
      kind: "ready",
      ready: { available: true, locales: ["en-US"], installed: [] },
    });
    expect(parseHelperLine('{"type":"ready","available":false,"reason":"macos"}')).toEqual({
      kind: "ready",
      ready: { available: false, reason: "macos" },
    });
    expect(parseHelperLine('{"type":"ready","available":false,"reason":"weird"}')).toEqual({
      kind: "ready",
      ready: { available: false, reason: "unavailable" },
    });
  });

  test("session events, checked", () => {
    expect(parseHelperLine('{"type":"text","id":"s1","final":"hello","volatile":"wor"}')).toEqual({
      kind: "event",
      event: { type: "text", id: "s1", final: "hello", volatile: "wor" },
    });
    expect(parseHelperLine('{"type":"done","id":"s1","text":"hi","cancelled":true}')).toEqual({
      kind: "event",
      event: { type: "done", id: "s1", text: "hi", cancelled: true },
    });
    expect(parseHelperLine('{"type":"state","id":"s1","state":"downloading"}')?.kind).toBe("event");
    expect(parseHelperLine('{"type":"state","id":"s1","state":"exploded"}')).toBeNull();
    expect(parseHelperLine('{"type":"text","id":"s1","final":1}')).toBeNull();
    expect(parseHelperLine('{"type":"error","id":"s1"}')).toEqual({
      kind: "event",
      event: { type: "error", id: "s1", reason: "analyzer", detail: "" },
    });
    expect(parseHelperLine("not json")).toBeNull();
    expect(parseHelperLine('{"type":"text","final":"","volatile":""}')).toBeNull();
  });
});

describe("command lines", () => {
  test("one JSON object per line; audio as base64", () => {
    expect(startLine({ id: "s1", locale: "", words: ["a"], engine: "apple" })).toBe('{"type":"start","id":"s1","locale":"","words":["a"]}\n');
    expect(JSON.parse(startLine({ id: "s1", locale: "tr", words: [], engine: "whisper" }, "/m"))).toMatchObject({ whisper: "/m" });
    const pcm = new Uint8Array([1, 0, 255, 127]);
    expect(JSON.parse(audioLine("s1", pcm))).toEqual({ type: "audio", id: "s1", pcm: Buffer.from(pcm).toString("base64") });
    // A view into a bigger buffer sends only its own bytes.
    const view = new Uint8Array([9, 9, 1, 0, 9]).subarray(2, 4);
    expect(JSON.parse(audioLine("s1", view)).pcm).toBe(Buffer.from([1, 0]).toString("base64"));
  });
});
