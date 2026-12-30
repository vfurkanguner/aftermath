import { formatShortcut } from "@/dock/shortcuts";
import { Button } from "@/components/ui/button";
import { IS_MAC } from "@/lib/os";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SIDEBAR_ID, SIDE_PANEL_ID, Z_SIDE_TOGGLE_CLASS } from "./ids";
import { useEffect } from "react";
import { getThreadMeta } from "@/data/store";
import { openDocs, openThread, useActiveChat } from "@/dock/dock-store";
import { toggleLeft, toggleRight, useSideLayout } from "./side-layout-store";
import { tabTitle } from "./side-kinds";
import { activeTabId, keyOfTab, usePanelTabs } from "./side-tabs-store";
import { clearRevealHint, showHinted, useRevealHint, useRevealHintElsewhere } from "./side-reveal";
import { Icon } from "@/components/ui/icon";
import { NeedsYouBell } from "@/shell/needs-you-bell";
import { useOnboardingLocal } from "@/onboarding/onboarding-store";
import { useIsHostOwner } from "@/remote/remote-config";

/*
 * The top bar's buttons (UI v3, ChatSlack.dc.html), absolutely placed on the window frame's 32 px
 * top bar: the sidebar toggle 14 px right of the traffic lights (it stays there whether the
 * sidebar is open or hidden); at the bar's right end the side-panel toggle, then help (Docs).
 */

/** The toggle's box: 28 px, centred in the top bar. */
const TOGGLE_TOP = "calc((var(--top-bar-height) - 28px) / 2)";
/** 14 px right of the lights' three dots; elsewhere the window's buttons stand at the right end. */
const TOGGLE_LEFT = IS_MAC ? "calc(var(--traffic-lights-left) + var(--traffic-lights-width) + 14px)" : "10px";
/** The top bar's quiet icon button (`.s3-icon.s3-sm`). */
const TOP_BUTTON = "size-7 rounded-md text-text-muted hover:text-text";

const tooltipOf = (open: boolean, what: "sidebar" | "side panel", shortcut: string): string =>
  `${open ? "Hide" : "Show"} ${what} ${shortcut}`;

export function SideToggles() {
  const { leftOpen, rightOpen } = useSideLayout();
  const hostOwner = useIsHostOwner();
  // Setup covers the panels these two open.
  const setup = useOnboardingLocal().framed;
  const leftLabel = tooltipOf(leftOpen, "sidebar", formatShortcut("toggle-sidebar"));
  const rightLabel = tooltipOf(rightOpen, "side panel", formatShortcut("toggle-side-panel"));
  // Card AFT-548: an agent revealed a side-panel tab in this chat while the owner was in another.
  const chatKey = useActiveChat()?.key ?? null;
  const hint = useRevealHint(chatKey);
  // ... or in another chat while the owner is in this one: named, a click goes there.
  const elsewhere = useRevealHintElsewhere(chatKey);
  // A hint goes once the open column shows what it points at, never just because its chat is in front.
  const shownTab = usePanelTabs().activeId;
  useEffect(() => {
    const key = !rightOpen || shownTab === null ? null : keyOfTab(shownTab);
    if (key !== null && activeTabId(key) === shownTab) clearRevealHint(key);
  }, [rightOpen, shownTab, hint, elsewhere]);
  const showHint = (): void => {
    if (chatKey !== null) showHinted(chatKey);
    if (!rightOpen) toggleRight();
  };
  const goElsewhere = (): void => {
    if (elsewhere === null) return;
    const meta = getThreadMeta(elsewhere.chatKey);
    if (meta !== undefined) openThread(elsewhere.chatKey, meta.projectId);
    showHinted(elsewhere.chatKey);
    if (!rightOpen) toggleRight();
  };
  const elsewhereTitle = elsewhere === null ? "" : (getThreadMeta(elsewhere.chatKey)?.title.trim() || "another thread");
  return (
    <>
      <div
        data-testid="toggle-sidebar-slot"
        className={cn("no-drag absolute flex h-7 items-center gap-1", Z_SIDE_TOGGLE_CLASS, setup && "invisible")}
        style={{ top: TOGGLE_TOP, left: TOGGLE_LEFT }}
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
              className={cn(TOP_BUTTON, leftOpen && "bg-s3-fill")}
            >
              <Icon name="sidebar" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{leftLabel}</TooltipContent>
        </Tooltip>
        {/* The sidebar holds the needs-you bell: hidden, a waiting chat still shows here. */}
        {leftOpen ? null : <NeedsYouBell place="top-bar" />}
      </div>
      <div
        className={`no-drag absolute right-(--window-buttons-end) ${Z_SIDE_TOGGLE_CLASS} flex h-7 items-center gap-1`}
        style={{ top: TOGGLE_TOP }}
      >
        {hint !== null ? (
          <button
            type="button"
            data-testid="side-reveal-hint"
            data-kind={hint}
            onClick={showHint}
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
              className={cn(TOP_BUTTON, rightOpen && "bg-s3-fill", setup && "invisible")}
            >
              <Icon name="sidePanel" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{rightLabel}</TooltipContent>
        </Tooltip>
        {/* Help: the Docs page (the host owner's, as the sidebar's Docs). */}
        {hostOwner ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button data-testid="open-help" variant="ghost" size="icon" aria-label="Help and docs" onClick={openDocs} className={TOP_BUTTON}>
                <Icon name="docs" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Help and docs</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    </>
  );
}
