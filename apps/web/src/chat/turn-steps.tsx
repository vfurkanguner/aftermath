import { type ReactNode, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { announceReaderJump } from "./reveal";
import { PlainSteps } from "./step-row";

/*
 * How a turn shows its work: one quiet line in plain words, that opens it. While it runs, that is its
 * live line (`turn-chrome.tsx`), or the agent's own task list (`task-card.tsx`) when it wrote one; once
 * it ended, "Worked for 1m 12s". Opened, the work is a list of what was done (`StepsBox`), and each row
 * opens to the command or the file itself.
 */

/** Folds the owner opened or closed, by id (a virtualised turn remounts and keeps the choice). */
const foldChoice = new Map<string, boolean>();

export const useFoldChoice = (id: string): readonly [boolean | undefined, (next: boolean) => void] => {
  const [chosen, setChosen] = useState<boolean | undefined>(() => foldChoice.get(id));
  return [
    chosen,
    (next) => {
      foldChoice.set(id, next);
      setChosen(next);
    },
  ];
};

/** A quiet line that opens what is behind it. Closed content is not in the page. */
export function Fold({ id, label, byDefault = false, testId = "turn-steps-toggle", icon, beside, end, children }: { id: string; label: string; icon?: ReactNode; /** Right after the line. */ beside?: ReactNode; /** At the far end of the line while it is closed. */ end?: ReactNode; byDefault?: boolean; testId?: string; children: ReactNode }) {
  const [chosen, setChosen] = useFoldChoice(id);
  const open = chosen ?? byDefault;
  return (
    <Collapsible open={open} onOpenChange={setChosen} className="group/fold not-prose w-full min-w-0">
      <div className="flex min-w-0 items-center">
      <CollapsibleTrigger
        data-testid={testId}
        // Opening grows the page above the end: the bottom pin lets go, so the line stays put.
        onClick={(e) => announceReaderJump(e.currentTarget)}
        className="-mx-1 flex min-h-6 min-w-0 items-center gap-2 rounded-sm px-1 text-ui-md text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
      >
        {icon}
        {label}
        <Icon name="chevronRight" size="sm" aria-hidden className="transition-transform duration-(--motion-fast) group-data-[state=open]/fold:rotate-90" />
      </CollapsibleTrigger>
      {beside}
      {open ? null : end}
      </div>
      <CollapsibleContent>
        <div data-testid="turn-steps" className="flex flex-col gap-3 pt-3">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** What was done, a row each. `live`: more are coming, so it stays a box with its newest in view. */
export function StepsBox({ live = false, children }: { live?: boolean; children: ReactNode }) {
  return (
    <div data-testid="turn-steps-box" className={cn("not-prose w-full min-w-0 overflow-hidden rounded-xl border border-sidebar-line", live && "flex max-h-88 flex-col-reverse overflow-y-auto")}>
      <PlainSteps.Provider value={true}>
        <div className="am-steps min-w-0">{children}</div>
      </PlainSteps.Provider>
    </div>
  );
}
