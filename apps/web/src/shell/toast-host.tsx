import { dismissToast, TOASTS_SHOWN_MAX, undoStartToast, useToasts } from "@/board/toast-store";
import { cn } from "@/lib/utils";
import { useSideLayout } from "@/side/side-layout-store";
import { toastColumnClass } from "./toast-layout";

/**
 * The board's toasts: a start toast per run started from this window (with Undo and its
 * countdown) and short notices. Mounted once, in the shell root. They stack in the sidebar's
 * column, above its footer: no board card is ever drawn there, so a toast covers none (the
 * audit's m08; bottom-center covered the chips of the cards under it); with the sidebar closed,
 * at the main pane's top right (`toast-layout`). The host owns the place; the board has no say. A toast whose undo window is open never folds into "+n" (final
 * review I1): with more of them than TOASTS_SHOWN_MAX the stack scrolls, and then takes the
 * pointer itself so a wheel over its gaps scrolls it too.
 */
export function ToastHost() {
  const { shown, hidden } = useToasts();
  const scrolls = shown.length > TOASTS_SHOWN_MAX;
  const { leftOpen } = useSideLayout();
  return (
    <div
      data-testid="toast-host"
      data-scrolls={scrolls ? "true" : "false"}
      role="status"
      aria-live="polite"
      data-place={leftOpen ? "sidebar" : "main"}
      className={cn(toastColumnClass(leftOpen), scrolls ? "pointer-events-auto" : "pointer-events-none")}
    >
      {shown.map((toast) =>
        toast.kind === "start" ? (
          <div
            key={toast.id}
            data-testid="start-toast"
            data-run-id={toast.runId}
            data-phase={toast.phase}
            className="pointer-events-auto flex shrink-0 items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px] text-text shadow-lg"
          >
            <span data-testid="start-toast-text" title={toast.text} className="line-clamp-2 min-w-0 flex-1 break-words">
              {toast.text}
            </span>
            {toast.undoable && (toast.phase === "pending" || toast.phase === "undoing" || toast.phase === "failed") ? (
              <button
                type="button"
                data-testid="start-toast-undo"
                aria-label="Undo"
                disabled={toast.phase === "undoing"}
                onClick={() => void undoStartToast(toast.runId)}
                className={cn(
                  // The one control that cancels paid work: body text on the toast (WCAG AA),
                  // underlined and outlined so it reads as a button.
                  "h-6 rounded border border-border px-2 text-[12px] font-medium text-text underline underline-offset-2",
                  "hover:bg-surface disabled:opacity-50",
                )}
              >
                Undo
                {toast.secondsLeft > 0 ? <span aria-hidden="true">{` (${toast.secondsLeft})`}</span> : null}
              </button>
            ) : null}
          </div>
        ) : (
          <button
            key={toast.id}
            type="button"
            data-testid="board-notice"
            title="Dismiss"
            onClick={() => dismissToast(toast.id)}
            className="pointer-events-auto shrink-0 rounded-lg border border-border bg-surface-2 px-3 py-2 text-left text-[13px] text-text shadow-lg"
          >
            {toast.text}
          </button>
        ),
      )}
      {hidden > 0 ? (
        <span data-testid="toast-more" className="self-start rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
          {`+${hidden}`}
        </span>
      ) : null}
    </div>
  );
}
