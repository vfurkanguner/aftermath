import type { IDockviewHeaderActionsProps } from "dockview-react";
import { useEffect, useRef } from "react";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useFirstProjectId } from "@/data/store";
import { newChatInGroup } from "./dock-store";
import { GroupMenuContent } from "./tab-menu";
import { Icon } from "@/components/ui/icon";

/** dockview's header around the tabs and the actions, and its empty strip after the tabs. */
const HEADER_SELECTOR = ".dv-tabs-and-actions-container";
const VOID_SELECTOR = ".dv-void-container";

/**
 * A marker per group, so the owner and the tests can count groups, and (UI 6) the group's menu: a
 * right click on the empty strip after the tabs opens New chat, Reopen closed tab and Close all.
 */
export function GroupActions({ group, isGroupActive }: IDockviewHeaderActionsProps) {
  const markerRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const strip = markerRef.current?.closest(HEADER_SELECTOR)?.querySelector<HTMLElement>(VOID_SELECTOR);
    if (strip === null || strip === undefined) return;
    strip.setAttribute("data-testid", "dock-group-strip");
    const onContextMenu = (e: MouseEvent): void => {
      const anchor = anchorRef.current;
      if (anchor === null) return;
      e.preventDefault();
      // The menu's trigger is a hidden anchor: the same right click, at the same point, goes there.
      anchor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }));
    };
    strip.addEventListener("contextmenu", onContextMenu);
    return () => strip.removeEventListener("contextmenu", onContextMenu);
  }, []);
  return (
    <div
      ref={markerRef}
      data-testid="dock-group"
      data-group-id={group.id}
      data-active={isGroupActive ? "true" : "false"}
      className="h-full"
    >
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <span ref={anchorRef} aria-hidden="true" className="hidden" />
        </ContextMenuTrigger>
        <GroupMenuContent groupId={group.id} />
      </ContextMenu>
    </div>
  );
}

/**
 * The group's "+", right after its last tab (dockview's left actions slot), as in a browser: a
 * new tab (a new chat) in this group. The strip scrolls its tabs; this stays in view after them.
 * UI v2 (DockTabs.dc.html): "New tab", a 28 px ghost square with the 8 px radius.
 */
export function GroupNewChat({ group }: IDockviewHeaderActionsProps) {
  const fallback = useFirstProjectId();
  return (
    <div className="flex h-full items-center pl-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="dock-new-chat"
            aria-label="New tab"
            className="flex size-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-sidebar-hover hover:text-text focus-visible:outline-2 focus-visible:outline-text-muted"
            onClick={() => newChatInGroup(group.id, fallback)}
          >
            <Icon name="add" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">New tab</TooltipContent>
      </Tooltip>
    </div>
  );
}
