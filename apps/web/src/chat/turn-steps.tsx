import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { announceReaderJump } from "./reveal";
import { useChoice, WORK_BOX } from "./work-box";

/**
 * A quiet line that opens what is behind it: a finished turn's work ("Worked for 1m 12s"), threads
 * and questions that are done with. Closed content is not in the page.
 */
export function Fold({ id, label, byDefault = false, testId = "turn-steps-toggle", icon, box = false, children }: { id: string; label: string; icon?: ReactNode; byDefault?: boolean; testId?: string; /** It opens to the rows of a box. */ box?: boolean; children: ReactNode }) {
  const [chosen, setChosen] = useChoice(`fold:${id}`);
  return (
    <Collapsible open={chosen ?? byDefault} onOpenChange={setChosen} className="group/fold not-prose w-full min-w-0">
      <CollapsibleTrigger
        data-testid={testId}
        // Opening grows the page above the end: the bottom pin lets go, so the line stays put.
        onClick={(e) => announceReaderJump(e.currentTarget)}
        className="-mx-1 flex min-h-6 min-w-0 items-center gap-2 rounded-sm px-1 text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
      >
        {icon}
        {label}
        <Icon name="chevronRight" size="sm" aria-hidden className="transition-transform duration-(--motion-fast) group-data-[state=open]/fold:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div data-testid="turn-steps" className={box ? "pt-2.5" : "flex flex-col pt-3"}>
          {box ? <div className={WORK_BOX}>{children}</div> : children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
