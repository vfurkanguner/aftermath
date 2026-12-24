import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { ASK_CARD_CLASS, ASK_FOOTER_CLASS } from "./ask-card";
import { planSteps } from "./plan-steps";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

/** The plan in an `ExitPlanMode` call's input; empty when the agent put it in its message instead. */
export const planTextOf = (input: unknown): string => {
  const plan = typeof input === "object" && input !== null ? (input as { plan?: unknown }).plan : undefined;
  return typeof plan === "string" ? plan.trim() : "";
};

/**
 * Claude's plan (plan mode's `ExitPlanMode`), for the owner to approve. Pending, it is a card
 * above the composer: the plan itself, then "Start", "Start, ask me first", or "Change the plan",
 * which opens a field for what to change and sends it back. Testids: `plan-card`, `plan-text`,
 * `plan-approve-auto`, `plan-approve-ask`, `plan-revise`, `plan-feedback-input`, `plan-feedback-send`.
 */
export function PlanCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const plan = planTextOf(part.input);
  const steps = useMemo(() => planSteps(plan), [plan]);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [sending, setSending] = useState(false);
  const send = (decision: "approve" | "deny", answer: { mode?: "auto" | "ask"; feedback?: string }) => {
    if (sending) return;
    setSending(true);
    void respond(threadId, part.requestId, decision, undefined, answer).finally(() => setSending(false));
  };
  return (
    <div data-testid="plan-card" className={cn(ASK_CARD_CLASS, "gap-3")}>
      <div className="flex items-center gap-3">
        <span data-testid="approval-title" data-tool={part.toolName} className="min-w-0 flex-1 text-ui-md font-semibold text-text">
          {agentLabel}'s plan
        </span>
        {steps === null ? null : <span className="shrink-0 text-ui-base text-text-muted">{`${steps.length} steps`}</span>}
      </div>
      {plan === "" ? (
        <p data-testid="plan-text" className="text-ui-md text-text-muted">
          {agentLabel} wrote the plan in its message above. Start it, or say what to change.
        </p>
      ) : steps === null ? (
        <div data-testid="plan-text" className="max-h-[40vh] overflow-y-auto">
          <RichMarkdown text={plan} scopeId={`plan-${part.requestId}`} streaming={false} holdDiagrams={false} variant="turn" />
        </div>
      ) : (
        <ol data-testid="plan-text" data-steps={steps.length} className="flex max-h-[40vh] flex-col gap-3.5 overflow-y-auto">
          {steps.map((s, i) => (
            <li key={i} className="flex min-w-0 gap-3">
              <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-s3-fill-2 text-ui-xs font-semibold text-text tabular-nums">
                {i + 1}
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ui-md font-medium text-text">{s.title}</span>
                {s.detail === "" ? null : <span className="text-ui-base text-text-muted">{s.detail}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
      {revising ? (
        <Textarea
          data-testid="plan-feedback-input"
          autoFocus
          rows={3}
          value={feedback}
          onChange={(e) => setFeedback(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && feedback.trim() !== "") send("deny", { feedback: feedback.trim() });
            if (e.key === "Escape") {
              // It closes the field; it does not reach the thread's own Esc, which stops the turn.
              e.preventDefault();
              setRevising(false);
            }
          }}
          placeholder="What should change? (⌘↩ to send)"
          aria-label="What should change in the plan"
        />
      ) : null}
      <div className={ASK_FOOTER_CLASS}>
        {revising ? (
          <>
            <Button data-testid="plan-revise-cancel" size="sm" variant="quiet" disabled={sending} onClick={() => setRevising(false)}>
              Cancel
            </Button>
            <span className="flex-1" />
            <Button data-testid="plan-feedback-send" size="sm" variant="primary" disabled={feedback.trim() === "" || sending} onClick={() => send("deny", { feedback: feedback.trim() })}>
              Send changes
            </Button>
          </>
        ) : (
          <>
            <Button data-testid="plan-revise" size="sm" variant="quiet" disabled={sending} onClick={() => setRevising(true)}>
              <Icon name="edit" size="sm" aria-hidden="true" />
              Change the plan
            </Button>
            <span className="flex-1" />
            <Button data-testid="plan-approve-ask" size="sm" variant="chip" title="Start, asking before each tool" disabled={sending} onClick={() => send("approve", { mode: "ask" })}>
              Start, ask me first
            </Button>
            <Button data-testid="plan-approve-auto" size="sm" variant="primary" title="Start, using tools without asking" disabled={sending} onClick={() => send("approve", { mode: "auto" })}>
              Start
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** A plan in its turn once answered: approved (and the mode it started in), sent back with the owner's words, or cancelled. */
export function PlanDecided({ part, decision }: { part: ApprovalPart; decision: Decision }) {
  const plan = planTextOf(part.input);
  const approved = decision !== "deny" && decision !== "cancelled";
  const [open, setOpen] = useState(false);
  const mark = approved ? "check" : decision === "deny" ? "rename" : "close";
  const label = approved
    ? `Plan approved${part.planMode === "auto" ? " · started" : part.planMode === "ask" ? " · started, asks first" : ""}`
    : decision === "deny"
      ? "Plan sent back"
      : "Cancelled";
  return (
    <div data-testid="approval-card" data-plan="" className="flex min-h-8 items-start gap-3 py-1.5 text-ui-base text-text-muted">
      <Icon name={mark} aria-hidden="true" className={cn("mt-px shrink-0", approved ? "text-ok" : "text-text-muted")} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2">
          <span data-testid="approval-decision">{label}</span>
          {plan === "" ? null : (
            <button type="button" data-testid="plan-toggle" className="text-text-muted underline-offset-2 hover:text-text hover:underline" onClick={() => setOpen(!open)}>
              {open ? "Hide plan" : "Show plan"}
            </button>
          )}
        </span>
        {part.feedback === null ? null : (
          <span data-testid="plan-feedback" className="text-text">
            “{part.feedback}”
          </span>
        )}
        {open && plan !== "" ? (
          <div className="mt-1 rounded-card border border-sidebar-line px-4 py-3 text-text">
            <RichMarkdown text={plan} scopeId={`plan-decided-${part.requestId}`} streaming={false} holdDiagrams={false} variant="turn" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
