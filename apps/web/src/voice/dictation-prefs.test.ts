import { describe, expect, test } from "vite-plus/test";
import { DEFAULT_PREFS, getDictationPrefs, parseWords, sameKey, sanitizePrefs, setDictationPrefs } from "./dictation-prefs";

describe("setDictationPrefs", () => {
  test("refuses to give both keys one combination; the other key stays on", () => {
    expect(setDictationPrefs({ hotkey: null, commandHotkey: "Alt+Space" })).toBe(true);
    // "Turn on" the dictation key at its default (⌥Space, the command key's now): refused.
    expect(setDictationPrefs({ hotkey: "Alt+Space" })).toBe(false);
    expect(getDictationPrefs()).toMatchObject({ hotkey: null, commandHotkey: "Alt+Space" });
    expect(sameKey("alt+Space", "Alt+Space")).toBe(true);
    expect(sameKey(null, "Alt+Space")).toBe(false);
  });
});

describe("sanitizePrefs", () => {
  test("defaults for anything missing or broken", () => {
    expect(sanitizePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs({ hotkey: "Space", commandHotkey: 3, locale: "../x" })).toEqual(DEFAULT_PREFS);
  });

  test("off stays off; keys are normalised", () => {
    expect(sanitizePrefs({ hotkey: null, commandHotkey: null })).toMatchObject({ hotkey: null, commandHotkey: null });
    expect(sanitizePrefs({ hotkey: "shift+ctrl+KeyD" }).hotkey).toBe("Ctrl+Shift+KeyD");
  });

  test("a command key equal to the dictation key is off", () => {
    expect(sanitizePrefs({ hotkey: "Ctrl+KeyD", commandHotkey: "ctrl+KeyD" })).toMatchObject({
      hotkey: "Ctrl+KeyD",
      commandHotkey: null,
    });
  });
});

describe("parseWords", () => {
  test("splits on new lines and commas, trims, drops blanks and repeats", () => {
    expect(parseWords("Aftermath\n  SpeechAnalyzer , vp\n\nAftermath,")).toEqual(["Aftermath", "SpeechAnalyzer", "vp"]);
  });

  test("drops overlong entries and caps the list", () => {
    expect(parseWords(`${"x".repeat(65)}\nok`)).toEqual(["ok"]);
    const many = Array.from({ length: 300 }, (_, i) => `w${i}`).join("\n");
    expect(parseWords(many)).toHaveLength(200);
  });
});

describe("sending prefs", () => {
  test("auto-send defaults to 3.5 s", () => {
    expect(DEFAULT_PREFS.autoSendMs).toBe(3_500);
    expect(sanitizePrefs({}).autoSendMs).toBe(3_500);
  });

  test("only the offered choices are kept; Off (null) stays off", () => {
    expect(sanitizePrefs({ autoSendMs: null }).autoSendMs).toBeNull();
    expect(sanitizePrefs({ autoSendMs: 2_000 }).autoSendMs).toBe(2_000);
    expect(sanitizePrefs({ autoSendMs: 5_000 }).autoSendMs).toBe(5_000);
    expect(sanitizePrefs({ autoSendMs: 1 }).autoSendMs).toBe(3_500);
    expect(sanitizePrefs({ autoSendMs: "2000" }).autoSendMs).toBe(3_500);
  });
});

test("the reply voice is kept as macOS names it; anything else is automatic", () => {
  expect(sanitizePrefs({ replyVoice: "com.apple.voice.compact.tr-TR.Yelda" }).replyVoice).toBe("com.apple.voice.compact.tr-TR.Yelda");
  for (const bad of [undefined, 3, "--voice", "a b"]) expect(sanitizePrefs({ replyVoice: bad }).replyVoice).toBe("");
});
