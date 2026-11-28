import { dismissToast, undoStartToast, useToasts } from "@/board/toast-store";
import { cn } from "@/lib/utils";

/**
 * The board's toasts, bottom-center above the dock: a start toast per run started from this
 * window (with Undo and its countdown) and short notices. Mounted once, in the shell root.
 */
export function ToastHost() {
  const { shown, hidden } = useToasts();
  return (
    <div
      data-testid="toast-host"
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2"
    >
      {shown.map((toast) =>
        toast.kind === "start" ? (
          <div
            key={toast.id}
            data-testid="start-toast"
            data-run-id={toast.runId}
            data-phase={toast.phase}
            className="pointer-events-auto flex items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px] text-text shadow-lg"
          >
            <span data-testid="start-toast-text" className="max-w-[360px] truncate">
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
            className="pointer-events-auto rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px] text-text shadow-lg"
          >
            {toast.text}
          </button>
        ),
      )}
      {hidden > 0 ? (
        <span data-testid="toast-more" className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
          {`+${hidden}`}
        </span>
      ) : null}
    </div>
  );
}
