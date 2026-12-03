import { actorLine } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { folderLine, reasonLine } from "./approval-copy";
import { respond } from "@/data/store";
import type { Decision, PartView, TurnState } from "@/data/thread-view";
import { toolSummary } from "./tool-summary";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

const DECISION_LABEL: Record<Decision, string> = {
  approve: "Approved",
  "approve-always": "Approved for this thread",
  "approve-folder": "Approved for this folder",
  deny: "Denied",
  cancelled: "Cancelled",
};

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
  const decision: Decision | null = part.decision ?? (turnState === "running" ? null : "cancelled");
  const outsideCwd = part.reason === "outside-cwd";
  const reason = reasonLine(part);
  const decide = (decision: "approve" | "approve-always" | "approve-folder" | "deny") =>
    void respond(threadId, part.requestId, decision);
  return (
    <div
      data-testid="approval-card"
      className="mb-4 flex flex-col gap-2 rounded-xl border border-border bg-surface p-4 text-sm"
    >
      <div data-testid="approval-title" className="font-medium text-text">
        {agentLabel} wants to run `{part.toolName}`
      </div>
      <div className="break-all text-text-muted">
        {toolSummary(part.toolName, part.input, false)}
      </div>
      {reason === null ? null : <div className="text-text-muted">{reason}</div>}
      {decision === null ? (
        <>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button data-testid="approval-approve" size="sm" onClick={() => decide("approve")}>
              Approve
            </Button>
            {part.allowAlways === "folder" && part.folder !== null ? (
              <Button
                data-testid="approval-allow-folder"
                size="sm"
                variant="secondary"
                title={part.folder}
                onClick={() => decide("approve-folder")}
              >
                Always allow this folder
              </Button>
            ) : null}
            {part.allowAlways === true && !outsideCwd ? (
              <Button
                data-testid="approval-approve-always"
                size="sm"
                variant="secondary"
                onClick={() => decide("approve-always")}
              >
                Approve always for this thread
              </Button>
            ) : null}
            <Button
              data-testid="approval-deny"
              size="sm"
              variant="outline"
              onClick={() => decide("deny")}
            >
              Deny
            </Button>
          </div>
          {/* What "Always allow this folder" grants, visible: the folder (maybe a whole repo), writes too. */}
          {part.allowAlways === "folder" && part.folder !== null ? (
            <div data-testid="approval-folder" className="break-all text-xs text-text-muted">
              {folderLine(part.folder)}
            </div>
          ) : null}
        </>
      ) : (
        <div data-testid="approval-decision" className="pt-1 text-text-muted">
          {DECISION_LABEL[decision]}
          {/* Attribution (remote-access Task 11): an answer another Mac gave. */}
          {part.decidedBy === null ? null : (
            <>
              {" "}
              <span data-testid="approval-actor">{actorLine(part.decidedBy)}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
