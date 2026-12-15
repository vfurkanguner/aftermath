import { describe, expect, test } from "vite-plus/test";
import { CARD_KEY_COPY, cardKeyIssue, cardKeyRefusalCopy, normalizeCardKeyInput } from "./card-key-view";

/* Card keys: the board settings' "Card key" field. */

describe("card key field", () => {
  test("input is upper-cased, spaces dropped, cut at 10 characters", () => {
    expect(normalizeCardKeyInput("aft")).toBe("AFT");
    expect(normalizeCardKeyInput(" p b2 ")).toBe("PB2");
    expect(normalizeCardKeyInput("abcdefghijkl")).toBe("ABCDEFGHIJ");
  });

  test("2 to 10 letters or digits, starting with a letter", () => {
    expect(cardKeyIssue("AFT")).toBeNull();
    expect(cardKeyIssue("PB2")).toBeNull();
    expect(cardKeyIssue("A")).toBe(CARD_KEY_COPY.invalid);
    expect(cardKeyIssue("2AB")).toBe(CARD_KEY_COPY.invalid);
    expect(cardKeyIssue("AF-T")).toBe(CARD_KEY_COPY.invalid);
    expect(cardKeyIssue("")).toBe(CARD_KEY_COPY.invalid);
  });

  test("the host's refusal reads as its reason", () => {
    expect(cardKeyRefusalCopy({ _tag: "ProjectKeyRefused", reason: "taken" })).toBe(CARD_KEY_COPY.taken);
    expect(cardKeyRefusalCopy({ _tag: "ProjectKeyRefused", reason: "invalid" })).toBe(CARD_KEY_COPY.invalid);
    expect(cardKeyRefusalCopy({ _tag: "NotFound" })).toBeUndefined();
    expect(cardKeyRefusalCopy("boom")).toBeUndefined();
  });
});
