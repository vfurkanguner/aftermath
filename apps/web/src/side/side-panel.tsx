import { Maximize2Icon, Minimize2Icon } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { activeChatPanelId, focusComposerIn } from "@/dock/dock-store";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { SIDE_PANEL_ID } from "./ids";
import {
  DOCK_MIN_PX,
  RIGHT_WIDTH_MIN_PX,
  rightWidthMax,
  setRightWidth,
  takeSideFocusRequest,
  toggleRightMaximised,
  useSideLayout,
} from "./side-layout-store";

/*
 * The right column's frame (Task 1): a header strip with the maximise button, a drag handle on its
 * left edge and an empty body that Task 2 fills. It sits beside the dock; when the main area is
 * narrower than the column plus the dock's minimum it overlays the dock's right part instead of
 * squeezing it (a normal panel, not modal). Closed, it is zero wide and `inert`.
 */

/** The strip's height: the dock's own tab strip (`--dv-tabs-and-actions-container-height`). */
const HEADER_HEIGHT_PX = 36;
/** The drag handle's hit width, on the column's left edge. */
const HANDLE_WIDTH_PX = 6;
/** One arrow-key step of the handle. */
const KEY_STEP_PX = 16;

interface Drag {
  readonly startX: number;
  readonly startWidth: number;
}

export function SidePanel() {
  const { rightOpen, rightWidth, rightMaximised } = useSideLayout();
  const rootRef = useRef<HTMLElement>(null);
  const [mainWidth, setMainWidth] = useState(0);
  // The window's width re-clamps the stored width; the value itself is only a re-render trigger.
  const [, setWindowWidth] = useState(window.innerWidth);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<Drag | null>(null);

  // The main area's width: the column's parent row spans exactly it.
  useEffect(() => {
    const row = rootRef.current?.parentElement;
    if (!row) return;
    const observer = new ResizeObserver(() => setMainWidth(row.getBoundingClientRect().width));
    observer.observe(row);
    setMainWidth(row.getBoundingClientRect().width);
    const onResize = (): void => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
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
      if (panel !== null) focusComposerIn(panel);
    }
  }, [rightOpen]);

  const width = Math.min(rightWidth, rightWidthMax());
  const overlay = rightOpen && !rightMaximised && mainWidth > 0 && mainWidth - width < DOCK_MIN_PX;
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
        floating ? "absolute inset-y-0 right-0 z-20" : "relative shrink-0",
        overlay && "shadow-[-8px_0_24px_-8px_rgb(0_0_0/0.5)]",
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
          aria-valuemax={rightWidthMax()}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onHandleKey}
          className="absolute inset-y-0 left-0 z-10 cursor-col-resize touch-none hover:bg-border focus-visible:bg-border"
          style={{ width: HANDLE_WIDTH_PX }}
        />
        <div
          className="flex shrink-0 items-center justify-end gap-1 border-b border-border bg-sidebar px-2"
          style={{ height: HEADER_HEIGHT_PX }}
        >
          <Button
            data-testid="side-panel-maximise"
            variant="ghost"
            size="icon"
            aria-label={rightMaximised ? "Restore side panel" : "Maximise side panel"}
            aria-pressed={rightMaximised}
            onClick={toggleRightMaximised}
            className="size-6 text-text-muted hover:text-text"
          >
            {rightMaximised ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </Button>
        </div>
        <div data-testid="side-panel-body" className="min-h-0 flex-1" />
      </div>
    </aside>
  );
}
