import { CheckIcon, CircleAlertIcon, CircleCheckIcon, ClockIcon, FlaskConicalIcon, PlayIcon } from "lucide-react";
import { useState } from "react";
import {
  dismissToast,
  type StartToast,
  type StartToastVerb,
  TOASTS_SHOWN_MAX,
  undoStartToast,
  useToasts,
} from "@/board/toast-store";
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
          <StartToastCard key={toast.id} toast={toast} />
        ) : (
          <button
            key={toast.id}
            type="button"
            data-testid="board-notice"
            data-tone={toast.tone}
            title="Dismiss"
            onClick={() => dismissToast(toast.id)}
            className={cn(CARD, "items-center gap-2.5 px-3 py-2 text-left")}
          >
            {toast.tone === "done" ? <CircleCheckIcon {...ICON} /> : <CircleAlertIcon {...ICON} />}
            {/* Notice copy can run to two sentences (a dropped move): it wraps, never cut. */}
            <span className="min-w-0 flex-1 break-words text-[13px] leading-[18px] text-text">{toast.text}</span>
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

/** Every toast's card: the same rounded surface; the bar is clipped to its corners. */
const CARD =
  "pointer-events-auto relative flex shrink-0 overflow-hidden rounded-lg border border-border bg-surface-2 text-text shadow-lg";
const ICON = { size: 14, "aria-hidden": true, className: "shrink-0 text-text-muted" } as const;

const VERB_ICON: Record<StartToastVerb, typeof PlayIcon> = {
  Starting: PlayIcon,
  Queued: ClockIcon,
  Testing: FlaskConicalIcon,
  "Already started": CheckIcon,
  "Could not undo": CircleAlertIcon,
};

/**
 * A start toast: an icon, the verb over the card's title (read apart, the title on one line), and
 * Undo with its seconds. The whole sentence (`start-toast-text`) is what a screen reader and the
 * e2e read; the two drawn lines are hidden from the accessibility tree so it is said once.
 */
function StartToastCard({ toast }: { toast: StartToast }) {
  const Icon = VERB_ICON[toast.verb];
  const open = toast.undoable && (toast.phase === "pending" || toast.phase === "undoing" || toast.phase === "failed");
  return (
    <div data-testid="start-toast" data-run-id={toast.runId} data-phase={toast.phase} className={cn(CARD, "items-center gap-2.5 py-2 pr-2 pl-3")}>
      <Icon {...ICON} />
      <span data-testid="start-toast-text" className="sr-only">
        {toast.text}
      </span>
      <div aria-hidden="true" className="flex min-w-0 flex-1 flex-col" title={toast.title === "" ? undefined : toast.title}>
        <span className="text-[11.5px] leading-4 text-text-muted">{toast.verb}</span>
        {toast.title === "" ? null : <span className="truncate text-[13px] leading-[18px] font-medium">{toast.title}</span>}
      </div>
      {open ? (
        <button
          type="button"
          data-testid="start-toast-undo"
          aria-label="Undo"
          disabled={toast.phase === "undoing"}
          onClick={() => void undoStartToast(toast.runId)}
          className={cn(
            // The one control that cancels paid work: body text on the toast (WCAG AA).
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-surface px-2.5 text-[12px] font-medium text-text outline-none",
            "hover:bg-control-hover focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
          )}
        >
          Undo
          {toast.secondsLeft > 0 ? (
            <span aria-hidden="true" className="text-text-muted tabular-nums">
              {toast.secondsLeft}
            </span>
          ) : null}
        </button>
      ) : null}
      {open && toast.secondsLeft > 0 ? (
        // Remounted when Undo failed, so it restarts from the time the window really has left.
        <UndoBar key={toast.phase === "failed" ? "failed" : "open"} deadline={toast.deadline} undoMs={toast.undoMs} paused={toast.phase === "undoing"} />
      ) : null}
    </div>
  );
}

/**
 * The undo window, draining: pure CSS (`am-undo-drain`, scaleX 1 → 0), no animation frame and no
 * timer. It runs for the time left when it mounts (a remounted host picks up where the window
 * is), freezes while Undo is in flight, and stands still under reduced motion (styles.css).
 */
function UndoBar({ deadline, undoMs, paused }: { deadline: number; undoMs: number; paused: boolean }) {
  const [leftMs] = useState(() => Math.max(0, Math.min(undoMs, deadline - performance.now())));
  return (
    <span
      aria-hidden="true"
      data-testid="start-toast-bar"
      className="am-undo-bar pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left bg-text-muted/40"
      style={{
        // Start already shrunk by the time gone, then drain linearly to 0.
        transform: `scaleX(${undoMs > 0 ? leftMs / undoMs : 0})`,
        animationDuration: `${leftMs}ms`,
        animationPlayState: paused ? "paused" : "running",
      }}
    />
  );
}
