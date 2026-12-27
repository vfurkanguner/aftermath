import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type ActiveChat,
  activeChatPanelId,
  focusComposerIn,
  getActiveChat,
  openThread,
  useActiveChat,
  useChatOfKey,
} from "@/dock/dock-store";
import { Button } from "@/components/ui/button";
import { getThreadMeta, isGeneralProjectId } from "@/data/store";
import { cn } from "@/lib/utils";
import { motionAllowed } from "@/motion/reduced";
import { MOTION_BASE_MS, MOTION_EASING } from "@/motion/tokens";
import { ensurePinnedTabs } from "./launcher/pinned-tabs";
import { usePinnedTools } from "./launcher/pin-store";
import { NewTabPage } from "./new-tab-page";
import { kindOf, NO_PROJECT_NOTE } from "./side-kinds";
import { SideTabStrip } from "./side-tab-strip";
import { chooseKind, keyOfTab, openNewTab, type SideTab, usePanelTabs } from "./side-tabs-store";
import { SIDE_PANEL_ID, SIDE_TABPANEL_ID, Z_SIDE_PANEL_CLASS, sideTabElementId } from "./ids";
import {
  DOCK_MIN_PX,
  RIGHT_WIDTH_MIN_PX,
  rightWidthMax,
  setDockInset,
  setRightWidth,
  takeSideFocusRequest,
  toggleRight,
  toggleRightMaximised,
  useSideLayout,
} from "./side-layout-store";
import { Icon } from "@/components/ui/icon";
import { CrashGuard } from "@/components/tab-crash";

/*
 * The right column's frame (Task 1): a header strip with the maximise button, a drag handle on its
 * left edge and an empty body that Task 2 fills. It sits beside the dock; when the main area is
 * narrower than the column plus the dock's minimum it overlays the dock's right part instead of
 * squeezing it (a normal panel, not modal). Closed, it is zero wide and `inert`.
 */

/**
 * The drag handle's hit zone: the minimum target size (WCAG 2.5.8, the UI audit's 24 px), inside
 * the column from its left border. Never over the dock: the chat's scrollbar sits at the dock's
 * right edge and must keep every pixel of it. The strip and the body start past the zone
 * (`HANDLE_STRIP_INSET_CLASS`, `HANDLE_BODY_INSET_CLASS`), so it covers no tab and no terminal
 * text; only a hairline shows.
 */
const HANDLE_HIT_PX = 24;
/** The tab strip's left inset: the handle's whole zone (24 px = Tailwind 6). */
const HANDLE_STRIP_INSET_CLASS = "pl-6";
/**
 * The body's inset: 16 px (Tailwind 4). The handle's last 8 px overlap a body view's own 8 px left
 * padding (the terminal's `pl-2`), so a terminal's text starts at the zone's edge, 24 px in.
 */
const HANDLE_BODY_INSET_CLASS = "pl-4";
/**
 * While the column overlays, the dock keeps at least this much width beside it: the column is
 * capped to what is left (never below its minimum) and the dock is inset by it, so the chat's
 * scrollbar and the composer's controls stay reachable (final review M3). The composer's narrow
 * layout starts at this width (`@max-[360px]/panel`).
 */
const OVERLAY_DOCK_FLOOR_PX = 360;
/** One arrow-key step of the handle. */
const KEY_STEP_PX = 16;

interface Drag {
  readonly startX: number;
  readonly startWidth: number;
}

/** The empty state's copy, with no chat to follow. */
const EMPTY_COPY = "Open a thread to use the side panel";

const SideNote = ({ text }: { text: string }) => (
  <div data-testid="side-empty" className="flex h-full items-center justify-center p-4 text-center text-xs text-text-muted">
    {text}
  </div>
);

/**
 * The tab the column shows, for the chat it was opened for: only this body is ever mounted. The
 * launcher (an empty column, a New tab page) opens its tool for `active`, the chat in front.
 */
function SideBody({ active, tab }: { active: ActiveChat | null; tab: SideTab | undefined }) {
  const own = useChatOfKey(tab === undefined ? null : keyOfTab(tab.id));
  const chat = tab === undefined || tab.kind === "new" ? (active ?? own) : own;
  if (chat === null) return tab === undefined ? <SideNote text={EMPTY_COPY} /> : null;
  if (tab === undefined) {
    return (
      <NewTabPage
        chat={chat}
        onChoose={(kind) => {
          // Checked first: a refused kind must not leave an empty New tab behind.
          if (kindOf(kind)?.enabled(chat) !== true) return null;
          const id = openNewTab(chat.key);
          return chooseKind(chat, id, kind) ? id : null;
        }}
      />
    );
  }
  if (tab.kind === "new") {
    return <NewTabPage chat={chat} onChoose={(kind) => (chooseKind(chat, tab.id, kind) ? tab.id : null)} />;
  }
  const kind = kindOf(tab.kind);
  if (kind?.needsProject === true && isGeneralProjectId(chat.projectId)) return <SideNote text={NO_PROJECT_NOTE} />;
  // Keyed by tab: another tab of the same kind mounts its own view, never reuses this one's.
  return (
    <CrashGuard key={tab.id} scope={`side-${tab.kind}`} note={() => "The thread beside it still works."}>
      {kind?.render({ chat, tab })}
    </CrashGuard>
  );
}

export function SidePanel() {
  const chat = useActiveChat();
  const { rightOpen, rightWidth, rightMaximised } = useSideLayout();
  const pinned = usePinnedTools();
  // A pinned tool keeps its tab in the open column's strip. Not on a chat switch: that changes nothing here.
  const hasChat = chat !== null;
  useEffect(() => {
    const front = getActiveChat();
    if (rightOpen && hasChat && front !== null) ensurePinnedTabs(front);
  }, [rightOpen, hasChat, pinned]);
  const rootRef = useRef<HTMLElement>(null);
  const [mainWidth, setMainWidth] = useState(0);
  // The widest the column may be in the current window; the STORED width is never clamped by it.
  const [cap, setCap] = useState(rightWidthMax);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<Drag | null>(null);

  // The main area's width: the column's parent row spans exactly it.
  useEffect(() => {
    const row = rootRef.current?.parentElement;
    if (!row) return;
    // The row spans the main area, so it resizes with the window: one observer feeds both values.
    const measure = (): void => {
      setMainWidth(row.getBoundingClientRect().width);
      setCap(rightWidthMax());
    };
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    measure();
    return () => observer.disconnect();
  }, []);

  // Focus follows a key or Spotlight toggle, once the new state has rendered.
  useEffect(() => {
    const request = takeSideFocusRequest();
    if (request === "into-panel") rootRef.current?.focus();
    else if (request === "to-composer") {
      const id = activeChatPanelId();
      const panel =
        id === null
          ? null
          : document.querySelector<HTMLElement>(
              `[data-testid="chat-panel"][data-panel-id="${CSS.escape(id)}"]`,
            );
      // Not on a chat (Settings, Usage, Board): the toggle keeps focus from dropping to the body.
      // Focus is handed back only: a folded composer stays folded (its floating button takes it).
      if (panel === null || !focusComposerIn(panel, { reveal: false })) {
        document.querySelector<HTMLElement>('[data-testid="toggle-side-panel"]')?.focus();
      }
    }
  }, [rightOpen]);

  const fitted = Math.max(RIGHT_WIDTH_MIN_PX, Math.min(rightWidth, cap));
  const overlay = rightOpen && !rightMaximised && mainWidth > 0 && mainWidth - fitted < DOCK_MIN_PX;
  const width = overlay
    ? Math.max(RIGHT_WIDTH_MIN_PX, Math.min(fitted, mainWidth - OVERLAY_DOCK_FLOOR_PX))
    : fitted;
  const inset = overlay ? width : 0;
  useEffect(() => setDockInset(inset), [inset]);
  // The tabpanel is named by the selected tab; an empty set (the launcher) has no tab, so no role.
  const { tabs, activeId } = usePanelTabs();
  const shown = tabs.find((t) => t.id === activeId);
  // A thread of its own opens as its own page from here; anything else fills the window.
  const active = shown?.thread;
  const page = active?.toolCallId === undefined ? active?.threadId : undefined;
  // Another tab's content fades in. Opacity only, on the frame around it: nothing in it is laid out
  // again. Not a web page: it is drawn over the window, outside the page's own layers.
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyFor = useRef({ activeId, rightOpen });
  const plain = shown?.kind !== "browser";
  useLayoutEffect(() => {
    const was = bodyFor.current;
    bodyFor.current = { activeId, rightOpen };
    if (!rightOpen || !was.rightOpen || was.activeId === activeId || !plain || !motionAllowed()) return;
    bodyRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOTION_BASE_MS, easing: MOTION_EASING });
  }, [activeId, rightOpen, plain]);
  const tabpanel = rightOpen && shown !== undefined;
  const floating = overlay || (rightOpen && rightMaximised);
  const shownWidth = !rightOpen ? 0 : rightMaximised ? mainWidth : width;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    drag.current = { startX: e.clientX, startWidth: width };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (d !== null) setRightWidth(d.startWidth + d.startX - e.clientX);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>): void => {
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
  };
  const onHandleKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "ArrowLeft") setRightWidth(width + KEY_STEP_PX);
    else if (e.key === "ArrowRight") setRightWidth(width - KEY_STEP_PX);
    else return;
    e.preventDefault();
  };

  return (
    <aside
      ref={rootRef}
      id={SIDE_PANEL_ID}
      data-testid="side-panel"
      role="complementary"
      aria-label="Side panel"
      data-open={rightOpen ? "true" : "false"}
      data-overlay={overlay ? "true" : "false"}
      data-maximised={rightMaximised ? "true" : "false"}
      tabIndex={-1}
      inert={!rightOpen}
      style={{ width: shownWidth }}
      className={cn(
        "no-drag overflow-hidden bg-bg outline-none",
        !dragging && "transition-[width] duration-(--motion-base) ease-(--motion-easing)",
        floating ? `absolute inset-y-0 right-0 ${Z_SIDE_PANEL_CLASS}` : "relative shrink-0",
        overlay && "[box-shadow:var(--side-overlay-shadow)]",
      )}
    >
      <div
        className="relative flex h-full flex-col border-l border-border"
        style={{ width: rightMaximised ? mainWidth : width }}
      >
        <div
          data-testid="side-panel-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize side panel"
          aria-valuenow={width}
          aria-valuemin={RIGHT_WIDTH_MIN_PX}
          aria-valuemax={cap}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onHandleKey}
          className="absolute inset-y-0 z-10 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-0 after:w-0.5 hover:after:bg-border focus-visible:after:bg-ring"
          style={{ width: HANDLE_HIT_PX, left: 0 }}
        />
        <div
          className={cn(
            "flex h-(--tabs-strip-height) shrink-0 items-center gap-1 border-b border-border bg-sidebar pr-2",
            HANDLE_STRIP_INSET_CLASS,
          )}
        >
          {/* A closed column mounts no tab strip and no body. */}
          {rightOpen && (chat !== null || tabs.length > 0) ? (
            <SideTabStrip chat={chat} />
          ) : (
            <div className="flex-1" />
          )}
          {page === undefined || rightMaximised ? null : (
            <Button
              data-testid="side-thread-page"
              variant="ghost"
              size="icon"
              aria-label="Open as its own page"
              title="Open as its own page"
              onClick={() => {
                const projectId = getThreadMeta(page)?.projectId;
                if (projectId === undefined) return;
                // The page takes the window's width: what stood beside its parent makes room.
                toggleRight();
                openThread(page, projectId);
              }}
              className="size-6 text-text-muted hover:text-text"
            >
              <Icon name="maximize" size="sm" />
            </Button>
          )}
          <Button
            data-testid="side-panel-maximise"
            variant="ghost"
            size="icon"
            aria-label={rightMaximised ? "Restore side panel" : "Maximise side panel"}
            aria-pressed={rightMaximised}
            onClick={toggleRightMaximised}
            className={cn("size-6 text-text-muted hover:text-text", page !== undefined && !rightMaximised && "hidden")}
          >
            {rightMaximised ? (
              <Icon name="minimize" size="sm" />
            ) : (
              <Icon name="maximize" size="sm" />
            )}
          </Button>
        </div>
        <div
          ref={bodyRef}
          data-testid="side-panel-body"
          id={SIDE_TABPANEL_ID}
          role={tabpanel ? "tabpanel" : undefined}
          aria-labelledby={tabpanel && activeId !== null ? sideTabElementId(activeId) : undefined}
          className={cn("min-h-0 flex-1", HANDLE_BODY_INSET_CLASS)}
        >
          {rightOpen ? <SideBody active={chat} tab={shown} /> : null}
        </div>
      </div>
    </aside>
  );
}
