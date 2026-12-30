import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { Elapsed, LiveWords } from "./live-words";
import { announceReaderJump } from "./reveal";
import { useElapsed } from "./turn-chrome";
import { useChoice, WORK_BOX } from "./work-box";

/**
 * All the work of a running turn, as one line: what the agent is doing now (`label`), how far it is
 * (`note`) and for how long. It opens to the work so far (`children`, null while there is none).
 * While it waits for the owner it says so, with a hand.
 * Testids `turn-running` / `turn-activity` are the ones e2e reads.
 */
export function WorkLine({ turnId, startedAt, label, note, waiting = false, children }: { turnId: string; startedAt?: number | undefined; label: string; note?: string | undefined; waiting?: boolean; children?: ReactNode }) {
  const elapsed = useElapsed(turnId, startedAt);
  const [open, setOpen] = useChoice(`${turnId}:live`);
  const words = (
    <>
      <span aria-hidden="true" className="flex w-3.5 shrink-0 items-center justify-center">
        {waiting ? <Icon name="ask" size="sm" className="text-status-waiting" /> : <Spinner role={undefined} aria-label={undefined} className="size-3.5" />}
      </span>
      <span data-testid={waiting ? "turn-awaiting-approval" : "turn-activity"} className="flex min-w-0 items-center gap-2">
        <LiveWords label={waiting ? "Waiting for you" : label} still={waiting} />
        {note === undefined ? null : <span className="shrink-0 text-text-muted tabular-nums">{note}</span>}
      </span>
      {/* Hidden from assistive tech: the line sits in the conversation's live log, and a clock
          re-rendered every second would be announced every second. The activity label speaks. */}
      {note === undefined ? null : (
        <span aria-hidden="true" className="text-text-muted">
          ·
        </span>
      )}
      <span data-testid="turn-elapsed" aria-hidden="true" className="shrink-0 text-text-muted tabular-nums">
        <Elapsed ms={elapsed} />
      </span>
    </>
  );
  const line = "flex min-h-7 min-w-0 max-w-full items-center gap-2 text-left text-ui-md text-text";
  if (children === undefined || children === null) {
    return (
      <div data-testid="turn-running" className={line}>
        {words}
      </div>
    );
  }
  return (
    <Collapsible data-testid="turn-running" open={open ?? false} onOpenChange={setOpen} className="group/work flex w-full min-w-0 flex-col items-start gap-2.5">
      <CollapsibleTrigger data-testid="turn-work-toggle" className={cn(line, "rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring")} onClick={(e) => announceReaderJump(e.currentTarget)}>
        {words}
        <Icon name="chevronRight" size="sm" aria-hidden className="shrink-0 text-text-muted transition-transform duration-(--motion-fast) group-data-[state=open]/work:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="w-full min-w-0">
        <div data-testid="turn-steps" className={WORK_BOX}>
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
