import { expect, test } from "vite-plus/test";
import { sortVoices, voiceLabel } from "./reply-voices";

const voice = (name: string, language: string, quality = 1): SpeechVoice => ({ id: `v.${name}`, name, language, quality });

test("the owner's languages come first, the better voices first in each", () => {
  const list = [voice("Anna", "de-DE"), voice("Samantha", "en-US"), voice("Zoe", "en-US", 3), voice("Yelda", "tr-TR")];
  expect(sortVoices(list, ["en-TR", "tr-TR"]).map((v) => v.name)).toEqual(["Zoe", "Samantha", "Yelda", "Anna"]);
});

test("a label names the language and a better voice's quality once", () => {
  expect(voiceLabel(voice("Yelda", "tr-TR"), "Türkçe")).toBe("Yelda · Türkçe");
  expect(voiceLabel(voice("Zoe", "en-US", 3), "English")).toBe("Zoe (Premium) · English");
  expect(voiceLabel(voice("Zoe (Premium)", "en-US", 3), "English")).toBe("Zoe (Premium) · English");
});
