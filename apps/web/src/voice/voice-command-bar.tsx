import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import {
  confirmVoiceToast,
  dismissVoiceToast,
  undoVoiceToast,
  useVoiceToast,
  type VoiceToast,
} from "./command-runner";
import { dismissDictationError, useDictation } from "./dictation";
import { useDictationPrefs } from "./dictation-prefs";
import { formatHotkey, parseHotkey } from "./hotkey";
import { joinTranscript } from "./transcript";
import { Icon } from "@/components/ui/icon";

const BAR_CLASS =
  "pointer-events-auto flex max-w-[min(560px,calc(100vw-48px))] items-center gap-3 rounded-xl border border-border bg-surface-2 px-3.5 py-2 text-[13px] text-text shadow-lg";
const BUTTON_CLASS =
  "h-6 shrink-0 rounded-md bg-surface px-2 text-xs text-text outline-none hover:bg-border focus-visible:ring-[3px] focus-visible:ring-ring/50";
/** What the listening bar suggests saying. */
const EXAMPLES = "“send”, “approve”, “stop”, “new thread”, “open the board” · “gönder”, “onayla”, “yeni sohbet”";

/**
 * A pending command's countdown, as a shrinking line (none when motion is reduced). Keyed by the
 * toast and its pause, so each run of the clock starts full.
 */
function Countdown({ toast }: { toast: Extract<VoiceToast, { kind: "pending" }> }) {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (toast.paused) return;
    const frame = requestAnimationFrame(() => setStarted(true));
    return () => cancelAnimationFrame(frame);
  }, [toast.paused]);
  return (
    <span aria-hidden="true" className="absolute inset-x-3 bottom-0 h-[2px] overflow-hidden rounded-full motion-reduce:hidden">
      <span
        className="block h-full origin-left bg-text-muted ease-linear"
        style={{
          transform: started ? "scaleX(0)" : "scaleX(1)",
          transitionProperty: "transform",
          transitionDuration: `${toast.durationMs}ms`,
        }}
      />
    </span>
  );
}

/** The command's answer: a note, a countdown with Undo, an Undo, or a confirmation. */
function ToastBar({ toast }: { toast: VoiceToast }) {
  return (
    <div
      data-testid="voice-toast"
      data-kind={toast.kind}
      // A confirmation is announced at once; the buttons are a fallback to saying "yes".
      role={toast.kind === "confirm" ? "alert" : "status"}
      aria-live={toast.kind === "confirm" ? "assertive" : "polite"}
      className={cn(BAR_CLASS, "relative")}
    >
      <span className="min-w-0 flex-1">
        {toast.text}
        {toast.kind === "pending" && toast.paused ? <span className="text-text-muted"> (waiting while you speak)</span> : null}
        {(toast.kind === "pending" || toast.kind === "confirm") && toast.aside !== undefined ? (
          <span data-testid="voice-toast-aside" className="block text-xs text-text-muted">
            {toast.aside}
          </span>
        ) : null}
      </span>
      {toast.kind === "pending" || toast.kind === "undoable" ? (
        <button type="button" data-testid="voice-toast-undo" className={BUTTON_CLASS} onClick={undoVoiceToast}>
          Undo
        </button>
      ) : null}
      {toast.kind === "confirm" ? (
        <>
          <button type="button" data-testid="voice-toast-confirm" className={cn(BUTTON_CLASS, "text-danger")} onClick={confirmVoiceToast}>
            {toast.confirmLabel}
          </button>
          <button type="button" data-testid="voice-toast-keep" className={BUTTON_CLASS} onClick={dismissVoiceToast}>
            Keep
          </button>
        </>
      ) : null}
      {toast.kind === "note" ? (
        <button
          type="button"
          aria-label="Dismiss"
          className="rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onClick={dismissVoiceToast}
        >
          <Icon name="close" size="sm" />
        </button>
      ) : null}
      {toast.kind === "pending" && !toast.paused ? <Countdown key={toast.id} toast={toast} /> : null}
    </div>
  );
}

/**
 * Voice commands, bottom centre of the dock: while the command key listens, what it hears and
 * what can be said; then the command's answer (`command-runner.ts`); and a command's failure.
 */
export function VoiceCommandBar() {
  const view = useDictation();
  const toast = useVoiceToast();
  const { commandHotkey } = useDictationPrefs();
  const parsed = commandHotkey === null ? null : parseHotkey(commandHotkey);
  const key = parsed === null ? null : formatHotkey(parsed);
  const listening = view.purpose === "command" && view.phase !== "idle";
  const error = view.error?.purpose === "command" ? view.error.message : null;
  if (!listening && toast === null && error === null) return null;
  const heard = joinTranscript(view.settled, view.volatile);
  const status =
    view.phase === "finishing" ? "Working out the command…" : view.phase === "downloading" ? "Downloading the speech model…" : "Say a command";
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex flex-col items-center gap-2">
      {/* Above the listening bar too: a waiting command's Undo stays in reach while you speak. */}
      {toast !== null ? <ToastBar toast={toast} /> : null}
      {listening ? (
        <div data-testid="voice-command-bar" data-phase={view.phase} className={cn(BAR_CLASS, "flex-col items-stretch gap-1")}>
          <div className="flex items-center gap-2 text-[12px] text-text-muted">
            <Icon name="mic" size="sm" className="text-danger" aria-hidden="true" />
            <span role="status" aria-live="polite" className="font-medium text-text">
              {status}
            </span>
            <span className="ml-auto truncate">
              {view.mode === "hold" && key !== null ? `Release ${key} to run` : key !== null ? `${key} to run` : null} · Esc to cancel
            </span>
          </div>
          <p data-testid="voice-command-heard" className="text-[13px] leading-5">
            {heard !== "" ? heard : <span className="text-text-muted">{EXAMPLES}</span>}
          </p>
        </div>
      ) : null}
      {!listening && error !== null ? (
        <div role="alert" data-testid="voice-command-error" className={BAR_CLASS}>
          <span className="flex-1">{error}</span>
          <button type="button" aria-label="Dismiss" className="text-text-muted hover:text-text" onClick={dismissDictationError}>
            <Icon name="close" size="sm" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
