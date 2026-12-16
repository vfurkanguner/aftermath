import { formatShortcut } from "@/dock/shortcuts";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SIDEBAR_ID, SIDE_PANEL_ID, Z_SIDE_TOGGLE_CLASS } from "./ids";
import { useEffect } from "react";
import { getThreadMeta } from "@/data/store";
import { openThread, useActiveChat } from "@/dock/dock-store";
import { toggleLeft, toggleRight, useSideLayout } from "./side-layout-store";
import { tabTitle } from "./side-kinds";
import { clearRevealHint, useRevealHint, useRevealHintElsewhere } from "./side-reveal";
import { Icon } from "@/components/ui/icon";

/*
 * The two toggles, absolutely placed on the window frame. The sidebar toggle sits at the right
 * end of the sidebar card's top row (the traffic lights at its left end, Sidebar.dc.html) and rides
 * the card's edge as the sidebar opens and closes; hidden, it stands just right of the lights in
 * the content's top strip (app.tsx grows that strip to the row's height). The side-panel toggle
 * stays at the window's top strip's right end.
 */

/** The toggle's box (`size-6`). */
const TOGGLE_PX = "24px";
/** Vertically centred in the sidebar card's top row, level with the traffic lights. */
const TOGGLE_TOP = `calc(var(--shell-card-gap) + (var(--sidebar-top-row) - ${TOGGLE_PX}) / 2)`;
/** Open: the icon the lights' inset from the card's right edge (the button pads it by 4 px). */
const TOGGLE_LEFT_OPEN = `calc(var(--shell-card-gap) + var(--rail-width) + var(--sidebar-width) - var(--traffic-lights-inset) + 4px - ${TOGGLE_PX})`;
/** Hidden: one gap right of the lights, which stay at the window's top-left. */
const TOGGLE_LEFT_HIDDEN = "calc(var(--shell-card-gap) + var(--traffic-lights-inset) + var(--traffic-lights-width) + var(--shell-card-gap))";

const tooltipOf = (open: boolean, what: "sidebar" | "side panel", shortcut: string): string =>
  `${open ? "Hide" : "Show"} ${what} ${shortcut}`;

export function SideToggles() {
  const { leftOpen, rightOpen } = useSideLayout();
  const leftLabel = tooltipOf(leftOpen, "sidebar", formatShortcut("toggle-sidebar"));
  const rightLabel = tooltipOf(rightOpen, "side panel", formatShortcut("toggle-side-panel"));
  // Card AFT-548: an agent revealed a side-panel tab in this chat while the owner was in another.
  const chatKey = useActiveChat()?.key ?? null;
  const hint = useRevealHint(chatKey);
  // ... or in another chat while the owner is in this one: named, a click goes there.
  const elsewhere = useRevealHintElsewhere(chatKey);
  useEffect(() => {
    if (rightOpen && hint !== null) clearRevealHint(chatKey);
  }, [rightOpen, hint, chatKey]);
  const goElsewhere = (): void => {
    if (elsewhere === null) return;
    const meta = getThreadMeta(elsewhere.chatKey);
    if (meta !== undefined) openThread(elsewhere.chatKey, meta.projectId);
    if (!rightOpen) toggleRight();
  };
  const elsewhereTitle = elsewhere === null ? "" : (getThreadMeta(elsewhere.chatKey)?.title.trim() || "another chat");
  return (
    <>
      <div
        data-testid="toggle-sidebar-slot"
        className={`no-drag absolute ${Z_SIDE_TOGGLE_CLASS} flex size-6 items-center transition-[left] duration-(--motion-base) ease-(--motion-easing)`}
        style={{ top: TOGGLE_TOP, left: leftOpen ? TOGGLE_LEFT_OPEN : TOGGLE_LEFT_HIDDEN }}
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
              <Icon name="sidebar" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{leftLabel}</TooltipContent>
        </Tooltip>
      </div>
      <div
        className={`no-drag absolute top-0 right-2 ${Z_SIDE_TOGGLE_CLASS} flex h-7 items-center gap-1`}
      >
        {hint !== null && !rightOpen ? (
          <button
            type="button"
            data-testid="side-reveal-hint"
            data-kind={hint}
            onClick={toggleRight}
            className="rounded-full bg-accent/15 px-2 py-0.5 text-xs text-text hover:bg-accent/25"
          >
            Agent opened {tabTitle(hint)}
          </button>
        ) : elsewhere !== null ? (
          <button
            type="button"
            data-testid="side-reveal-hint"
            data-kind={elsewhere.kind}
            data-chat={elsewhere.chatKey}
            onClick={goElsewhere}
            title={`Go to ${elsewhereTitle}`}
            className="max-w-80 truncate rounded-full bg-accent/15 px-2 py-0.5 text-xs text-text hover:bg-accent/25"
          >
            Agent opened {tabTitle(elsewhere.kind)} in {elsewhereTitle}
          </button>
        ) : null}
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
              <Icon name="sidePanel" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{rightLabel}</TooltipContent>
        </Tooltip>
      </div>
    </>
  );
}
