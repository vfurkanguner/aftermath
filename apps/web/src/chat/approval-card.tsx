import { Button } from "@/components/ui/button";
import { respond } from "@/data/store";
import type { Decision, PartView, TurnState } from "@/data/thread-view";
import { toolSummary } from "./tool-summary";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

const DECISION_LABEL: Record<Decision, string> = {
  approve: "Approved",
  "approve-always": "Approved for this thread",
  deny: "Denied",
  cancelled: "Cancelled",
};

const reasonLine = (part: ApprovalPart): string | null =>
  part.reason === "outside-cwd"
    ? `Writes outside the project: ${part.path ?? "unknown path"}`
    : part.reason === "e2e-unsandboxed"
      ? "This chat's Bash is sandboxed, but the e2e suite runs the tests it wrote without the sandbox."
      : null;

/** Ruling K-R12: what the owner is asked, by reason (the tool's own name otherwise). */
const askLine = (part: ApprovalPart, agentLabel: string): string =>
  part.reason === "e2e-unsandboxed"
    ? `${agentLabel} wants to run e2e tests outside its sandbox`
    : `${agentLabel} wants to run \`${part.toolName}\``;

export function ApprovalCard({
  threadId,
  part,
  agentLabel,
  turnState,
}: {
  threadId: string;
  part: ApprovalPart;
  agentLabel: string;
  turnState: TurnState;
}) {
  // A request still pending in a turn that ended can never be answered.
  const decision: Decision | null =
    part.decision ?? (turnState === "running" ? null : "cancelled");
  // Never remembered: an outside-cwd write, or e2e tests outside the sandbox (K-R12).
  const outsideCwd = part.reason === "outside-cwd" || part.reason === "e2e-unsandboxed";
  const reason = reasonLine(part);
  const decide = (decision: "approve" | "approve-always" | "deny") =>
    void respond(threadId, part.requestId, decision);
  return (
    <div
      data-testid="approval-card"
      className="mb-4 flex flex-col gap-2 rounded-xl border border-border bg-surface p-4 text-sm"
    >
      <div data-testid="approval-title" className="font-medium text-text">
        {askLine(part, agentLabel)}
      </div>
      <div className="break-all text-text-muted">{toolSummary(part.toolName, part.input, false)}</div>
      {reason === null ? null : <div className="text-text-muted">{reason}</div>}
      {decision === null ? (
        <div className="flex flex-wrap gap-2 pt-1">
          <Button data-testid="approval-approve" size="sm" onClick={() => decide("approve")}>
            Approve
          </Button>
          {part.allowAlways && !outsideCwd ? (
            <Button
              data-testid="approval-approve-always"
              size="sm"
              variant="secondary"
              onClick={() => decide("approve-always")}
            >
              Approve always for this thread
            </Button>
          ) : null}
          <Button data-testid="approval-deny" size="sm" variant="outline" onClick={() => decide("deny")}>
            Deny
          </Button>
        </div>
      ) : (
        <div data-testid="approval-decision" className="pt-1 text-text-muted">
          {DECISION_LABEL[decision]}
        </div>
      )}
    </div>
  );
}
