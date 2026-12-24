import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  answerOf,
  buildAnswers,
  type Choice,
  EMPTY_CHOICE,
  OTHER_LABEL,
  parseQuestions,
  type Question,
  toggle,
} from "./question-answers";
import { Icon } from "@/components/ui/icon";
import { ASK_CARD_CLASS, ASK_FOOTER_CLASS } from "./ask-card";
import { ChoiceRow } from "./choice-row";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

/**
 * Claude's `AskUserQuestion`, answered here. Pending, it is a card above the composer, one question
 * at a time: its options (radio, or checkboxes for a multi-select), an
 * "Other" choice with a text field, the picked option's preview; Next (a single choice moves on by
 * itself), Back, Skip, and Send on the last. Answered, it
 * shrinks to the questions and their answers in its turn. Testids: `question-card`, `question`,
 * `question-option` (`data-label`, `aria-checked`), `question-other-input`, `question-submit`,
 * `question-skip`, `question-answer`.
 */
export function QuestionCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const questions = parseQuestions(part.input);
  const [choices, setChoices] = useState<Choice[]>(() => questions.map(() => EMPTY_CHOICE));
  // One question at a time: the one shown, then the next once it is answered.
  const [rawStep, setStep] = useState(0);
  const step = Math.max(0, Math.min(rawStep, questions.length - 1));
  // After the owner moved between questions (never on the card's first show): focus goes to the
  // new question, so a keyboard user is not dropped to the page when the old one unmounts.
  const moved = useRef(false);
  const go = (next: number) => {
    clearTimeout(advance.current);
    moved.current = true;
    setStep(next);
  };
  const [sending, setSending] = useState(false);
  const advance = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(advance.current), []);
  const answers = buildAnswers(questions, choices);
  const last = step >= questions.length - 1;
  const current = questions[step];
  const currentAnswered = current !== undefined && answerOf(current, choices[step] ?? EMPTY_CHOICE) !== null;
  const set = (i: number, c: Choice) => {
    setChoices((prev) => prev.map((x, j) => (j === i ? c : x)));
    // A single choice (not "Other", which still needs its text) moves on by itself, after a beat
    // that lets the pick show.
    const q = questions[i];
    clearTimeout(advance.current);
    if (q !== undefined && !q.multiSelect && !c.other && c.picked.length > 0 && i < questions.length - 1) {
      // Only from the question it was armed on: a Back or Next meanwhile wins.
      advance.current = setTimeout(() => {
        moved.current = true;
        setStep((s) => (s === i ? i + 1 : s));
      }, AUTO_ADVANCE_MS);
    }
  };
  const send = (decision: "approve" | "deny") => {
    if (sending) return;
    setSending(true);
    void respond(threadId, part.requestId, decision, decision === "approve" && answers !== null ? answers : undefined).finally(() =>
      setSending(false),
    );
  };
  return (
    <div data-testid="question-card" data-step={step} className={cn(ASK_CARD_CLASS, "gap-3")}>
      <span data-testid="approval-title" data-tool={part.toolName} className="sr-only">
        {agentLabel} has {questions.length === 1 ? "a question" : `${questions.length} questions`}
      </span>
      {current === undefined ? null : (
        <QuestionField
          key={current.question}
          index={step}
          count={questions.length}
          question={current}
          choice={choices[step] ?? EMPTY_CHOICE}
          onChange={(c) => set(step, c)}
          focusOnShow={moved.current}
        />
      )}
      <div className={ASK_FOOTER_CLASS}>
        <Button data-testid="question-skip" size="sm" variant="quiet" disabled={sending} onClick={() => send("deny")}>
          Skip
        </Button>
        <span className="flex-1" />
        {step > 0 ? (
          <Button data-testid="question-back" size="sm" variant="quiet" disabled={sending} onClick={() => go(step - 1)}>
            Back
          </Button>
        ) : null}
        {last ? (
          <Button data-testid="question-submit" size="sm" variant="primary" disabled={answers === null || sending} onClick={() => send("approve")}>
            Send
          </Button>
        ) : (
          <Button data-testid="question-next" size="sm" variant="primary" disabled={!currentAnswered} onClick={() => go(step + 1)}>
            Next
          </Button>
        )}
      </div>
    </div>
  );
}

/** How long a single choice stays shown before the card moves to the next question. */
const AUTO_ADVANCE_MS = 250;

function QuestionField({
  index,
  count,
  question,
  choice,
  onChange,
  focusOnShow,
}: {
  index: number;
  count: number;
  question: Question;
  choice: Choice;
  onChange: (c: Choice) => void;
  /** Shown by a move between questions: its picked (else first) option takes the focus. */
  focusOnShow: boolean;
}) {
  const id = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusOnShow) return;
    const group = groupRef.current;
    // An open "Other" field first (its text is what is left to type), then the pick, then the first option.
    (group?.querySelector<HTMLElement>('[data-testid="question-other-input"]') ??
      group?.querySelector<HTMLElement>('[data-testid="question-option"][aria-checked="true"]') ??
      group?.querySelector<HTMLElement>('[data-testid="question-option"]'))?.focus();
    // Once, when this question is shown.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The picked option's preview (a mockup, a snippet), when it has one. Never on hover or focus:
  // the tray grows upward as it opens, which would move the rows out from under the pointer.
  const shownPreview = question.options.find((o) => choice.picked.includes(o.label) && o.preview !== undefined)?.preview;
  const rows: Array<{ label: string; description: string; isOther: boolean }> = [
    ...question.options.map((o) => ({ label: o.label, description: o.description, isOther: false })),
    { label: OTHER_LABEL, description: "", isOther: true },
  ];
  return (
    <div ref={groupRef} data-testid="question" data-index={index} role="group" aria-labelledby={`${id}-q`} className="flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span id={`${id}-q`} className="text-ui-md font-semibold text-text">
            {question.question}
          </span>
          {question.multiSelect ? <span className="text-ui-base text-text-muted">Choose all that apply</span> : null}
        </div>
        {count > 1 ? (
          <span data-testid="question-progress" aria-label={`Question ${index + 1} of ${count}`} className="shrink-0 text-ui-base text-text-muted tabular-nums">
            {index + 1} of {count}
          </span>
        ) : null}
      </div>
      <div role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby={`${id}-q`} className="-mx-1.5 flex flex-col gap-0.5">
        {rows.map((row) => {
          const checked = row.isOther ? choice.other : choice.picked.includes(row.label);
          return (
            <div key={row.label} className="flex flex-col">
              <ChoiceRow
                data-testid="question-option"
                data-label={row.label}
                on={checked}
                many={question.multiSelect}
                title={row.isOther ? "Something else…" : row.label}
                detail={row.description}
                onClick={() => onChange(toggle(question, choice, row.isOther ? null : row.label))}
              />
              {row.isOther && checked ? (
                <Input
                  data-testid="question-other-input"
                  autoFocus
                  aria-label={`Your answer: ${question.question}`}
                  value={choice.otherText}
                  onChange={(e) => onChange({ ...choice, otherText: e.currentTarget.value })}
                  placeholder="Type your answer"
                  className="mx-1.5 mt-2 w-auto"
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {shownPreview === undefined ? null : (
        <pre data-testid="question-preview" className="max-h-40 overflow-auto rounded-lg bg-s3-fill px-3 py-2.5 font-mono text-ui-sm whitespace-pre-wrap text-text">
          {shownPreview}
        </pre>
      )}
    </div>
  );
}

/**
 * An answered (skipped, or cancelled) question in its turn: one muted line per question and its
 * answer. `approval-decision` keeps the approvals' testid for the outcome.
 */
export function QuestionDecided({ part, decision }: { part: ApprovalPart; decision: Decision }) {
  const questions = parseQuestions(part.input);
  // Approved is answered, with or without stored answers (a question approved before the card existed).
  const answered = decision !== "deny" && decision !== "cancelled";
  const mark = answered ? "check" : decision === "deny" ? "skip" : "cancelled";
  return (
    <div data-testid="approval-card" data-question="" className="flex min-h-8 items-start gap-3 py-1.5 text-ui-base text-text-muted">
      <Icon name={mark} aria-hidden="true" className={cn("mt-px shrink-0", answered ? "text-ok" : "text-text-muted")} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span data-testid="approval-decision">{answered ? "Answered" : decision === "deny" ? "Skipped" : "Cancelled"}</span>
        {answered && part.answers !== null
          ? questions.map((q) => (
              <span key={q.question} data-testid="question-answer" className="min-w-0">
                <span className="text-text-muted">{q.header === "" ? q.question : q.header}: </span>
                <span className="text-text">{part.answers?.[q.question] ?? "—"}</span>
              </span>
            ))
          : null}
      </div>
    </div>
  );
}
