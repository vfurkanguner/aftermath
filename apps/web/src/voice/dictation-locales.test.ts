import { describe, expect, it } from "vite-plus/test";
import { languageName, languageNames } from "./dictation-locales";

describe("languageName", () => {
  it("names a language in itself, capitalised, without a code", () => {
    expect(languageName("tr-TR")).toBe("Türkçe");
    expect(languageName("de-DE")).toBe("Deutsch");
    expect(languageName("en-US")).toBe("English");
    expect(languageName("fr-FR")).toBe("Français");
  });

  it("falls back to the tag when ICU has no name", () => {
    expect(languageName("zz-ZZ")).toBe("zz-ZZ");
  });
});

describe("languageNames", () => {
  it("adds the region only where two tags share a language", () => {
    const names = languageNames(["en-US", "en-GB", "tr-TR"]);
    expect(names.get("tr-TR")).toBe("Türkçe");
    expect(names.get("en-US")).not.toBe(names.get("en-GB"));
    expect(names.get("en-US")).not.toMatch(/en-US/);
    expect(names.get("en-GB")).not.toMatch(/en-GB/);
  });
});
