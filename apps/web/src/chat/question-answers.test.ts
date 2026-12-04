import { describe, expect, test } from "vite-plus/test";
import { buildAnswers, EMPTY_CHOICE, parseQuestions, toggle } from "./question-answers";

const input = {
  questions: [
    {
      question: "Which library should we use?",
      header: "Library",
      multiSelect: false,
      options: [
        { label: "date-fns", description: "Small" },
        { label: "luxon", description: "Zones", preview: "import { DateTime } from 'luxon'" },
      ],
    },
    {
      question: "Which features do you want?",
      header: "Features",
      multiSelect: true,
      options: [
        { label: "Dark mode", description: "" },
        { label: "Export", description: "" },
        { label: "Sync", description: "" },
      ],
    },
  ],
};

describe("question answers", () => {
  test("reads the questions defensively", () => {
    const qs = parseQuestions(input);
    expect(qs).toHaveLength(2);
    expect(qs[0]!.options[1]!.preview).toBe("import { DateTime } from 'luxon'");
    expect(qs[1]!.multiSelect).toBe(true);
    expect(parseQuestions(null)).toEqual([]);
    expect(parseQuestions({ questions: [{ header: "x" }, 3, { question: "Ok?", options: [{ label: "" }, { label: "Yes" }] }] })).toEqual([
      { question: "Ok?", header: "", multiSelect: false, options: [{ label: "Yes", description: "" }] },
    ]);
  });

  test("single choice, multi choice in listed order, and Other", () => {
    const [single, multi] = parseQuestions(input) as [ReturnType<typeof parseQuestions>[0], ReturnType<typeof parseQuestions>[0]];
    let a = toggle(single, EMPTY_CHOICE, "date-fns");
    a = toggle(single, a, "luxon");
    let b = toggle(multi, EMPTY_CHOICE, "Sync");
    b = toggle(multi, b, "Dark mode");
    expect(buildAnswers([single, multi], [a, b])).toEqual({
      "Which library should we use?": "luxon",
      "Which features do you want?": "Dark mode, Sync",
    });
    // Multi-select with Other: the typed text after the picked labels.
    b = { ...toggle(multi, b, null), otherText: "  Offline  " };
    expect(buildAnswers([multi], [b])).toEqual({ "Which features do you want?": "Dark mode, Sync, Offline" });
    // Single "Other" replaces the pick.
    const o = { ...toggle(single, a, null), otherText: "dayjs" };
    expect(buildAnswers([single], [o])).toEqual({ "Which library should we use?": "dayjs" });
  });

  test("an unanswered question, or Other left empty, gives no answers yet", () => {
    const [single, multi] = parseQuestions(input) as [ReturnType<typeof parseQuestions>[0], ReturnType<typeof parseQuestions>[0]];
    expect(buildAnswers([single, multi], [toggle(single, EMPTY_CHOICE, "luxon"), EMPTY_CHOICE])).toBeNull();
    expect(buildAnswers([single], [toggle(single, EMPTY_CHOICE, null)])).toBeNull();
    expect(buildAnswers([], [])).toBeNull();
  });
});
