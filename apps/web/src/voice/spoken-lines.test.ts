import { expect, test } from "vite-plus/test";
import { sentencesOf, spokenLine } from "./spoken-lines";

test("a reply splits at sentence ends, not at a version number's dots", () => {
  expect(sentencesOf("Checkout and search. Both wait on v1.2 now! Done")).toEqual(["Checkout and search.", "Both wait on v1.2 now!", "Done"]);
  expect(sentencesOf("")).toEqual([]);
});

test("the sentence being read moves on with time and stays on the last one", () => {
  const text = "Checkout and search. Both wait on one slow fixture.";
  expect(spokenLine(text, 0)).toEqual({ now: "Checkout and search.", next: "Both wait on one slow fixture." });
  expect(spokenLine(text, 2)).toEqual({ now: "Both wait on one slow fixture.", next: "" });
  expect(spokenLine(text, 60)).toEqual({ now: "Both wait on one slow fixture.", next: "" });
});
