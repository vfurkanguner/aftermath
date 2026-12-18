import type { IDockviewHeaderActionsProps } from "dockview-react";
import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from "react";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useFirstProjectId } from "@/data/store";
import { newChatInGroup } from "./dock-store";
import { GroupMenuContent } from "./tab-menu";
import { Icon } from "@/components/ui/icon";

/** dockview's header around the tabs and the actions, and its empty strip after the tabs. */
const HEADER_SELECTOR = ".dv-tabs-and-actions-container";
const VOID_SELECTOR = ".dv-void-container";

/** The strip's quiet square buttons ("+" and "…", UI v3 `.s3-icon.s3-sm`): 26 px, the 8 px radius. */
const STRIP_BUTTON =
  "flex size-6.5 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-s3-fill hover:text-text focus-visible:outline-2 focus-visible:outline-tint aria-expanded:bg-s3-fill-2 aria-expanded:text-text";

/**
 * A marker per group, so the owner and the tests can count groups, and (UI 6) the group's menu: a
 * right click on the empty strip after the tabs opens New chat, Reopen closed tab and Close all.
 * UI v3: the strip ends in "…" (Tab actions), which opens the same menu under itself.
 */
export function GroupActions({ group, isGroupActive }: IDockviewHeaderActionsProps) {
  const markerRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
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
  const [open, setOpen] = useState(false);
  /** The menu was open when the "…" was pressed: that press closed it, so the click does not reopen it. */
  const wasOpen = useRef(false);
  /** The "…" opened the menu: closing it gives focus back to the "…", unless a click elsewhere closed it. */
  const byButton = useRef(false);
  const outside = useRef(false);
  const openFromButton = (e: ReactMouseEvent<HTMLButtonElement>): void => {
    const anchor = anchorRef.current;
    if (anchor === null || wasOpen.current) {
      wasOpen.current = false;
      return;
    }
    byButton.current = true;
    outside.current = false;
    if (e.detail === 0) {
      // Enter or Space: through the trigger's own menu key, so it opens as a keyboard open (on its
      // first item), at the anchor under the "…".
      anchor.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true }));
      return;
    }
    const box = e.currentTarget.getBoundingClientRect();
    // The menu opens at a point: under the "…", its right edge on the button's (Radix flips it in).
    anchor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.right, clientY: box.bottom + 4 }));
  };
  return (
    <div
      ref={markerRef}
      data-testid="dock-group"
      data-group-id={group.id}
      data-active={isGroupActive ? "true" : "false"}
      className="relative flex h-full items-center"
    >
      <ContextMenu modal={false} onOpenChange={setOpen}>
        <ContextMenuTrigger asChild>
          {/* A point, not a box: the menu's keyboard open places the menu at the strip's foot. */}
          <span ref={anchorRef} aria-hidden="true" className="pointer-events-none absolute right-0 bottom-0 size-0" />
        </ContextMenuTrigger>
        <GroupMenuContent
          groupId={group.id}
          onInteractOutside={() => {
            outside.current = true;
          }}
          onCloseAutoFocus={(e) => {
            const back = byButton.current && !outside.current;
            byButton.current = false;
            outside.current = false;
            if (!back) return;
            e.preventDefault();
            buttonRef.current?.focus();
          }}
        />
      </ContextMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={buttonRef}
            type="button"
            data-testid="dock-tab-actions"
            aria-label="Tab actions"
            aria-haspopup="menu"
            aria-expanded={open && byButton.current}
            className={STRIP_BUTTON}
            onPointerDown={() => {
              wasOpen.current = open;
            }}
            onPointerLeave={() => {
              wasOpen.current = false;
            }}
            onClick={openFromButton}
          >
            <Icon name="more" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Tab actions</TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * The group's "+", right after its last tab (dockview's left actions slot), as in a browser: a
 * new tab (a new chat) in this group. The strip scrolls its tabs; this stays in view after them.
 * UI v3 (ChatSlack.dc.html): "New tab", a 26 px quiet square with the 8 px radius.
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
            className={STRIP_BUTTON}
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
