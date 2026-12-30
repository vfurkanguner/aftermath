import { type ReactNode } from "react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { stepState, stringField, type ToolPart } from "./steps";
import { RowEnd, RowTrigger, useChoice, WORK_BOX } from "./work-box";

/**
 * A helper that another helper started: what it was asked to do, its own work (`children`, drawn by
 * the turn) and, once done, its report. Open while it runs, unless the owner closed it.
 */
export function SubagentGroup({ part, turnOpen, children, report }: { part: ToolPart; /** The turn still runs: a call with no result yet is working; after the turn, it was stopped. */ turnOpen: boolean; children: ReactNode; report: ReactNode }) {
  const said = stepState(part);
  const state = said === "running" && !turnOpen ? "stopped" : said;
  const [chosen, setChosen] = useChoice(`subagent:${part.toolCallId}`);
  const description = stringField(part, "description") ?? "Subagent";
  const prompt = stringField(part, "prompt");
  return (
    <Collapsible open={chosen ?? state === "running"} onOpenChange={setChosen} data-testid="subagent-group" data-run-state={state} className={WORK_BOX}>
      <RowTrigger data-testid="subagent-toggle" end={state === "done" ? null : <RowEnd bad={state === "error"}>{state === "running" ? "Working" : state === "error" ? "Failed" : "Stopped"}</RowEnd>}>
        <span data-testid="subagent-title" className="min-w-0 truncate" title={description}>
          {description}
        </span>
      </RowTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 px-3.5 py-3">
          {prompt === undefined ? null : (
            <details data-testid="subagent-prompt" className="text-ui-sm text-text-muted">
              <summary className="flex min-h-6 w-fit cursor-pointer items-center outline-none select-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring">Instructions</summary>
              <p className="mt-1.5 break-words whitespace-pre-wrap">{prompt}</p>
            </details>
          )}
          {children}
          {state === "running" || state === "stopped" || report === null ? null : <div data-testid="subagent-report">{report}</div>}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
