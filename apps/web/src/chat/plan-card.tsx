import { useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

/** The plan in an `ExitPlanMode` call's input; empty when the agent put it in its message instead. */
export const planTextOf = (input: unknown): string => {
  const plan = typeof input === "object" && input !== null ? (input as { plan?: unknown }).plan : undefined;
  return typeof plan === "string" ? plan.trim() : "";
};

/**
 * Claude's plan (plan mode's `ExitPlanMode`), for the owner to approve. Pending, it is a row of
 * the composer's tray: the plan itself, then "Start with Auto", "Start with Ask", or "Revise",
 * which opens a field for what to change and sends it back. Testids: `plan-card`, `plan-text`,
 * `plan-approve-auto`, `plan-approve-ask`, `plan-revise`, `plan-feedback-input`, `plan-feedback-send`.
 */
export function PlanCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const plan = planTextOf(part.input);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [sending, setSending] = useState(false);
  const send = (decision: "approve" | "deny", answer: { mode?: "auto" | "ask"; feedback?: string }) => {
    if (sending) return;
    setSending(true);
    void respond(threadId, part.requestId, decision, undefined, answer).finally(() => setSending(false));
  };
  return (
    <div data-testid="plan-card" className="flex shrink-0 flex-col gap-4 px-5 pt-4 pb-4 text-sm">
      <div className="flex items-center gap-2.5 text-[12px] leading-5 text-text-muted">
        <AgentMark kind="claude" className="size-6" />
        <span data-testid="approval-title" data-tool={part.toolName}>
          {agentLabel}'s plan is ready
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <Icon name="plan" size="sm" aria-hidden="true" />
          Plan mode
        </span>
      </div>
      {plan === "" ? (
        <p data-testid="plan-text" className="text-[14px] leading-6 text-text-muted">
          {agentLabel} wrote the plan in its message above. Approve it to start, or say what to change.
        </p>
      ) : (
        <div data-testid="plan-text" className="max-h-[40vh] overflow-y-auto rounded-xl border border-border bg-surface-2/50 px-5 py-4">
          <RichMarkdown text={plan} scopeId={`plan-${part.requestId}`} streaming={false} holdDiagrams={false} variant="turn" />
        </div>
      )}
      {revising ? (
        <div className="flex flex-col gap-2">
          <textarea
            data-testid="plan-feedback-input"
            autoFocus
            rows={3}
            value={feedback}
            onChange={(e) => setFeedback(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && feedback.trim() !== "") send("deny", { feedback: feedback.trim() });
              if (e.key === "Escape") setRevising(false);
            }}
            placeholder="What should change? (⌘↩ to send)"
            aria-label="What should change in the plan"
            className="resize-none rounded-xl border border-border bg-surface px-4 py-3 text-[14px] leading-6 text-text outline-none focus:border-tint"
          />
        </div>
      ) : null}
      {/* Pinned to the tray's bottom edge: a long plan scrolls, the answers stay in reach. */}
      <div className="sticky bottom-0 -mx-5 -mb-4 flex flex-wrap items-center gap-1.5 border-t border-border bg-surface px-5 py-3">
        {revising ? (
          <>
            <Button data-testid="plan-revise-cancel" size="sm" variant="ghost" className="text-text-muted" disabled={sending} onClick={() => setRevising(false)}>
              <Icon name="close" size="auto" aria-hidden="true" />
              Cancel
            </Button>
            <Button
              data-testid="plan-feedback-send"
              size="sm"
              className="ml-auto"
              disabled={feedback.trim() === "" || sending}
              onClick={() => send("deny", { feedback: feedback.trim() })}
            >
              <Icon name="send" size="auto" aria-hidden="true" />
              Send changes
            </Button>
          </>
        ) : (
          <>
            <Button data-testid="plan-revise" size="sm" variant="ghost" className="text-text-muted" disabled={sending} onClick={() => setRevising(true)}>
              <Icon name="rename" size="auto" aria-hidden="true" />
              Revise
            </Button>
            <Button
              data-testid="plan-approve-ask"
              size="sm"
              variant="outline"
              className="ml-auto"
              title="Start, asking before each tool"
              disabled={sending}
              onClick={() => send("approve", { mode: "ask" })}
            >
              <Icon name="ask" size="auto" aria-hidden="true" />
              Start with Ask
            </Button>
            <Button
              data-testid="plan-approve-auto"
              size="sm"
              title="Start, using tools without asking"
              disabled={sending}
              onClick={() => send("approve", { mode: "auto" })}
            >
              <Icon name="trusted" size="auto" aria-hidden="true" />
              Start with Auto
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
    ? `Plan approved${part.planMode === "auto" ? " · started with Auto" : part.planMode === "ask" ? " · started with Ask" : ""}`
    : decision === "deny"
      ? "Plan sent back"
      : "Cancelled";
  return (
    <div data-testid="approval-card" data-plan="" className="mb-4 flex items-start gap-2.5 text-[12px] leading-5 text-text-muted">
      <Icon name={mark} aria-hidden="true" className={cn("mt-0.5 shrink-0", approved ? "text-ok" : "text-text-muted")} />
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
          <div className="mt-1 rounded-xl border border-border bg-surface-2/50 px-4 py-3 text-text">
            <RichMarkdown text={plan} scopeId={`plan-decided-${part.requestId}`} streaming={false} holdDiagrams={false} variant="turn" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
