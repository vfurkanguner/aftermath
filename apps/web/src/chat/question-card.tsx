import { BanIcon, CheckIcon, MessageCircleQuestionIcon, SkipForwardIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import {
  buildAnswers,
  type Choice,
  EMPTY_CHOICE,
  OTHER_LABEL,
  parseQuestions,
  type Question,
  toggle,
} from "./question-answers";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

/**
 * Claude's `AskUserQuestion`, answered here. Pending, it is a row of the tray docked on the
 * composer: each question with its options (radio, or checkboxes for a multi-select), an "Other"
 * choice with a text field, the picked option's preview, then Skip and Submit. Answered, it
 * shrinks to the questions and their answers in its turn. Testids: `question-card`, `question`,
 * `question-option` (`data-label`, `aria-checked`), `question-other-input`, `question-submit`,
 * `question-skip`, `question-answer`.
 */
export function QuestionCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const questions = parseQuestions(part.input);
  const [choices, setChoices] = useState<Choice[]>(() => questions.map(() => EMPTY_CHOICE));
  const [sending, setSending] = useState(false);
  const answers = buildAnswers(questions, choices);
  const set = (i: number, c: Choice) => setChoices((prev) => prev.map((x, j) => (j === i ? c : x)));
  const send = (decision: "approve" | "deny") => {
    if (sending) return;
    setSending(true);
    void respond(threadId, part.requestId, decision, decision === "approve" && answers !== null ? answers : undefined).finally(() =>
      setSending(false),
    );
  };
  return (
    <div data-testid="question-card" className="flex shrink-0 flex-col gap-3 px-4 pt-3 pb-3 text-sm">
      <div className="flex items-center gap-2 text-[12px] leading-5 text-text-muted">
        <MessageCircleQuestionIcon aria-hidden="true" className="size-4 shrink-0 text-warn" />
        <span data-testid="approval-title" data-tool={part.toolName}>
          {agentLabel} has {questions.length === 1 ? "a question" : `${questions.length} questions`}
        </span>
      </div>
      {questions.map((q, i) => (
        <QuestionField key={q.question} index={i} question={q} choice={choices[i] ?? EMPTY_CHOICE} onChange={(c) => set(i, c)} />
      ))}
      {/* Pinned to the tray's bottom edge: a long card scrolls, Skip and Submit stay in reach. */}
      <div className="sticky bottom-0 -mx-4 -mb-3 flex items-center justify-end gap-1 border-t border-warn/10 bg-[color-mix(in_oklab,var(--surface)_96%,var(--warn))] px-4 py-2">
        <Button data-testid="question-skip" size="sm" variant="ghost" className="text-text-muted" disabled={sending} onClick={() => send("deny")}>
          <SkipForwardIcon aria-hidden="true" />
          Skip
        </Button>
        <Button data-testid="question-submit" size="sm" disabled={answers === null || sending} onClick={() => send("approve")}>
          <CheckIcon aria-hidden="true" />
          Submit
        </Button>
      </div>
    </div>
  );
}

function QuestionField({
  index,
  question,
  choice,
  onChange,
}: {
  index: number;
  question: Question;
  choice: Choice;
  onChange: (c: Choice) => void;
}) {
  const id = useId();
  // The picked option's preview (a mockup, a snippet), when it has one. Never on hover or focus:
  // the tray grows upward as it opens, which would move the rows out from under the pointer.
  const shownPreview = question.options.find((o) => choice.picked.includes(o.label) && o.preview !== undefined)?.preview;
  const role = question.multiSelect ? "checkbox" : "radio";
  const rows: Array<{ label: string; description: string; isOther: boolean }> = [
    ...question.options.map((o) => ({ label: o.label, description: o.description, isOther: false })),
    { label: OTHER_LABEL, description: "", isOther: true },
  ];
  return (
    <div data-testid="question" data-index={index} role="group" aria-labelledby={`${id}-q`} className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        {question.header === "" ? null : (
          <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] leading-4 text-text-muted">{question.header}</span>
        )}
        <span id={`${id}-q`} className="text-[13px] leading-5 text-text">
          {question.question}
          {question.multiSelect ? <span className="text-text-muted"> (choose any)</span> : null}
        </span>
      </div>
      <div role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby={`${id}-q`} className="flex flex-col gap-0.5">
        {rows.map((row) => {
          const checked = row.isOther ? choice.other : choice.picked.includes(row.label);
          return (
            <div key={row.label} className="flex flex-col">
              <button
                type="button"
                role={role}
                aria-checked={checked}
                data-testid="question-option"
                data-label={row.label}
                onClick={() => onChange(toggle(question, choice, row.isOther ? null : row.label))}
                className={cn(
                  "flex w-full items-baseline gap-2.5 rounded-md border px-2.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                  checked ? "border-tint/60 bg-tint/10" : "border-border hover:bg-surface-2",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-3.5 shrink-0 translate-y-0.5 items-center justify-center border",
                    question.multiSelect ? "rounded-[4px]" : "rounded-full",
                    checked ? "border-tint bg-tint text-tint-foreground" : "border-text-muted/60",
                  )}
                >
                  {checked ? (
                    question.multiSelect ? <CheckIcon className="size-2.5" /> : <span className="size-1.5 rounded-full bg-current" />
                  ) : null}
                </span>
                {/* One line: the label, then its description, muted (wraps on a narrow panel). */}
                <span className="min-w-0 text-[13px] leading-5 text-text">
                  {row.label}
                  {row.description === "" ? null : <span className="ml-2 text-[12px] text-text-muted">{row.description}</span>}
                </span>
              </button>
              {row.isOther && checked ? (
                <input
                  data-testid="question-other-input"
                  autoFocus
                  aria-label={`Your answer: ${question.question}`}
                  value={choice.otherText}
                  onChange={(e) => onChange({ ...choice, otherText: e.currentTarget.value })}
                  placeholder="Type your answer"
                  className="mt-1 h-8 rounded-md border border-border bg-surface px-2.5 text-[13px] text-text outline-none focus:border-ring"
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {shownPreview === undefined ? null : (
        <pre
          data-testid="question-preview"
          className="max-h-32 overflow-auto rounded-md border border-border bg-surface px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre-wrap text-text"
        >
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
  const Mark = answered ? CheckIcon : decision === "deny" ? SkipForwardIcon : BanIcon;
  return (
    <div data-testid="approval-card" data-question="" className="mb-4 flex items-start gap-2.5 text-[12px] leading-5 text-text-muted">
      <Mark aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", answered ? "text-ok" : "text-text-muted")} />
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
