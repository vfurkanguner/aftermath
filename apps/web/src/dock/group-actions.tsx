import type { IDockviewHeaderActionsProps } from "dockview-react";
import { PlusIcon } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useFirstProjectId } from "@/data/store";
import { newChatInGroup } from "./dock-store";

/** No controls: a marker per group, so the owner and the tests can count groups. */
export function GroupActions({ group, isGroupActive }: IDockviewHeaderActionsProps) {
  return (
    <div
      data-testid="dock-group"
      data-group-id={group.id}
      data-active={isGroupActive ? "true" : "false"}
      className="h-full"
    />
  );
}

/**
 * The group's "+", right after its last tab (dockview's left actions slot), as in a browser: a
 * new chat in this group. The strip scrolls its tabs; this stays in view after them.
 */
export function GroupNewChat({ group }: IDockviewHeaderActionsProps) {
  const fallback = useFirstProjectId();
  return (
    <div className="flex h-full items-center px-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="dock-new-chat"
            aria-label="New chat"
            className="flex size-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-2 focus-visible:outline-text-muted"
            onClick={() => newChatInGroup(group.id, fallback)}
          >
            <PlusIcon className="size-4" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">New chat</TooltipContent>
      </Tooltip>
    </div>
  );
}
