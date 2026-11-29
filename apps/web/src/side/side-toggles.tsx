import { PanelLeftIcon, PanelRightIcon } from "lucide-react";
import { formatShortcut } from "@/dock/shortcuts";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SIDEBAR_ID, SIDE_PANEL_ID, Z_SIDE_TOGGLE_CLASS } from "./ids";
import { toggleLeft, toggleRight, useSideLayout } from "./side-layout-store";

/*
 * The two toggles, absolutely placed in the window's 28 px title strip so neither moves while a
 * side animates: the left one right of the traffic lights, the right one at the strip's right end.
 */

/** Clears the macOS traffic lights (hiddenInset) before the left toggle. */
const LEFT_TOGGLE_INSET_PX = 78;

const tooltipOf = (open: boolean, what: "sidebar" | "side panel", shortcut: string): string =>
  `${open ? "Hide" : "Show"} ${what} ${shortcut}`;

export function SideToggles() {
  const { leftOpen, rightOpen } = useSideLayout();
  const leftLabel = tooltipOf(leftOpen, "sidebar", formatShortcut("toggle-sidebar"));
  const rightLabel = tooltipOf(rightOpen, "side panel", formatShortcut("toggle-side-panel"));
  return (
    <>
      <div
        className={`no-drag absolute top-0 ${Z_SIDE_TOGGLE_CLASS} flex h-7 items-center`}
        style={{ left: LEFT_TOGGLE_INSET_PX }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              data-testid="toggle-sidebar"
              variant="ghost"
              size="icon"
              aria-label="Sidebar"
              aria-expanded={leftOpen}
              aria-controls={SIDEBAR_ID}
              onClick={toggleLeft}
              className="size-6 text-text-muted hover:text-text"
            >
              <PanelLeftIcon className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{leftLabel}</TooltipContent>
        </Tooltip>
      </div>
      <div
        className={`no-drag absolute top-0 right-2 ${Z_SIDE_TOGGLE_CLASS} flex h-7 items-center`}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              data-testid="toggle-side-panel"
              variant="ghost"
              size="icon"
              aria-label="Side panel toggle"
              aria-expanded={rightOpen}
              aria-controls={SIDE_PANEL_ID}
              onClick={toggleRight}
              className="size-6 text-text-muted hover:text-text"
            >
              <PanelRightIcon className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{rightLabel}</TooltipContent>
        </Tooltip>
      </div>
    </>
  );
}
