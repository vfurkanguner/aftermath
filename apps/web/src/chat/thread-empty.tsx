import { useEffect, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { TURN_SCROLL_CLASS } from "./turn-list";

const EMPTY_COPY = "Type your first message below to start this thread.";
const EMPTY_SCROLLER_LABEL = "Conversation";

/**
 * A thread with no turn yet: says what to do, and names the worktree branch when it has one.
 * Rendered only when the thread's meta says its head seq is 0 (known empty), never while unknown.
 *
 * In a short panel the empty state itself scrolls, and with no turn there is no control inside the
 * scroller to reach it by keyboard (axe scrollable-region-focusable). While it is shown, the
 * scroller takes focus and a name; a thread with turns has their controls, so it is left alone.
 */
export function ThreadEmpty({ branch }: { branch: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroller = ref.current?.closest<HTMLElement>(`.${TURN_SCROLL_CLASS}`);
    if (scroller == null || scroller.hasAttribute("tabindex")) return;
    scroller.tabIndex = 0;
    scroller.setAttribute("aria-label", EMPTY_SCROLLER_LABEL);
    return () => {
      scroller.removeAttribute("tabindex");
      scroller.removeAttribute("aria-label");
    };
  }, []);
  return (
    // UI v3 (HomeSlack's quiet empty states): one muted line, the worktree branch as a soft chip.
    <div ref={ref} data-testid="thread-empty" className="flex flex-col items-center gap-2.5 py-16 text-center text-ui-base text-text-muted">
      <p>{EMPTY_COPY}</p>
      {branch === null ? null : (
        <p className="inline-flex items-center gap-1.5">
          It works in its own worktree on branch
          <span className="inline-flex h-6 items-center gap-1 rounded-md bg-s3-fill px-2 font-mono text-ui-xs text-text">
            <Icon name="branch" size="sm" aria-hidden="true" className="text-text-muted" />
            {branch}
          </span>
        </p>
      )}
    </div>
  );
}
