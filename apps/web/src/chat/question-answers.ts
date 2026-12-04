/*
 * Claude's `AskUserQuestion` as the question card reads it, and the answers it sends back. The
 * input comes from the agent, so it is read defensively: anything malformed is dropped, never
 * thrown on.
 */

export interface QuestionOption {
  readonly label: string;
  readonly description: string;
  readonly preview?: string;
}

export interface Question {
  readonly question: string;
  readonly header: string;
  readonly multiSelect: boolean;
  readonly options: ReadonlyArray<QuestionOption>;
}

/** The label the card gives the free-text choice (the SDK expects the host to offer it). */
export const OTHER_LABEL = "Other";

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** The questions of an `AskUserQuestion` input; empty when it holds none the card can draw. */
export const parseQuestions = (input: unknown): Question[] => {
  const raw = typeof input === "object" && input !== null ? (input as { questions?: unknown }).questions : undefined;
  if (!Array.isArray(raw)) return [];
  const out: Question[] = [];
  for (const q of raw) {
    if (typeof q !== "object" || q === null) continue;
    const r = q as Record<string, unknown>;
    const question = str(r.question);
    if (question === undefined) continue;
    const options: QuestionOption[] = [];
    if (Array.isArray(r.options)) {
      for (const o of r.options) {
        if (typeof o !== "object" || o === null) continue;
        const label = str((o as Record<string, unknown>).label);
        if (label === undefined) continue;
        const preview = str((o as Record<string, unknown>).preview);
        options.push({
          label,
          description: str((o as Record<string, unknown>).description) ?? "",
          ...(preview === undefined ? {} : { preview }),
        });
      }
    }
    out.push({ question, header: str(r.header) ?? "", multiSelect: r.multiSelect === true, options });
  }
  return out;
};

/** One question's choice in the card: the labels picked, and the "Other" text when that is picked. */
export interface Choice {
  readonly picked: ReadonlyArray<string>;
  readonly other: boolean;
  readonly otherText: string;
}

export const EMPTY_CHOICE: Choice = { picked: [], other: false, otherText: "" };

/** A question's choice after the owner clicks `label` (or "Other", `label === null`). */
export const toggle = (q: Question, c: Choice, label: string | null): Choice => {
  if (!q.multiSelect) return label === null ? { ...c, picked: [], other: true } : { ...c, picked: [label], other: false };
  if (label === null) return { ...c, other: !c.other };
  return { ...c, picked: c.picked.includes(label) ? c.picked.filter((l) => l !== label) : [...c.picked, label] };
};

/** The answer a choice gives, or null while it gives none (nothing picked, or "Other" left empty). */
export const answerOf = (q: Question, c: Choice): string | null => {
  // The options in the order Claude listed them, then the owner's own words.
  const labels = q.options.map((o) => o.label).filter((l) => c.picked.includes(l));
  const other = c.other ? c.otherText.trim() : "";
  if (c.other && other === "") return null;
  const parts = other === "" ? labels : [...labels, other];
  return parts.length === 0 ? null : parts.join(", ");
};

/** Every question's answer, keyed by its text (the SDK's `answers`), or null while one is missing. */
export const buildAnswers = (questions: ReadonlyArray<Question>, choices: ReadonlyArray<Choice>): Record<string, string> | null => {
  // Nothing to answer (malformed input): nothing to send either; the owner can still Skip.
  if (questions.length === 0) return null;
  const answers: Record<string, string> = {};
  for (const [i, q] of questions.entries()) {
    const answer = answerOf(q, choices[i] ?? EMPTY_CHOICE);
    if (answer === null) return null;
    answers[q.question] = answer;
  }
  return answers;
};
