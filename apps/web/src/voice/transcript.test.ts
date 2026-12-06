import { describe, expect, it } from "vite-plus/test";
import { joinTranscript, needsSpaceBefore, transcriptSeparator } from "./transcript";

describe("joinTranscript", () => {
  it("puts one space between words of spaced scripts", () => {
    expect(joinTranscript("merhaba ", " dünya")).toBe("merhaba dünya");
    expect(joinTranscript("Guten Tag,", "wie geht's")).toBe("Guten Tag, wie geht's");
    expect(joinTranscript("привет", "мир")).toBe("привет мир");
    expect(joinTranscript("مرحبا", "بالعالم")).toBe("مرحبا بالعالم");
  });

  it("adds no space in scripts written without spaces", () => {
    expect(joinTranscript("今日は", "いい天気です。")).toBe("今日はいい天気です。");
    expect(joinTranscript("你好", "世界")).toBe("你好世界");
    expect(joinTranscript("สวัสดี", "ครับ")).toBe("สวัสดีครับ");
    expect(joinTranscript("天気です。", "Aftermath")).toBe("天気です。Aftermath");
  });

  it("keeps an empty side out", () => {
    expect(joinTranscript("", " 你好 ")).toBe("你好");
    expect(joinTranscript("hello", "")).toBe("hello");
  });

  it("separator for the live strip", () => {
    expect(transcriptSeparator("hello", "world")).toBe(" ");
    expect(transcriptSeparator("こんにちは", "世界")).toBe("");
  });
});

describe("needsSpaceBefore", () => {
  it("spaces dictated text off the word before it", () => {
    expect(needsSpaceBefore("Merhaba", "dünya")).toBe(true);
    expect(needsSpaceBefore("Aftermath", "は便利")).toBe(true);
  });

  it("not at the start, after whitespace, or inside an unspaced script", () => {
    expect(needsSpaceBefore("", "hello")).toBe(false);
    expect(needsSpaceBefore("hello ", "world")).toBe(false);
    expect(needsSpaceBefore("今日は", "晴れ")).toBe(false);
    expect(needsSpaceBefore("สวัสดี", "ครับ")).toBe(false);
  });
});
