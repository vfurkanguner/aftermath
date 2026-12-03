import { MicIcon, SquareIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { dictationAvailable, dismissDictationError, toggleDictation, useDictation } from "./dictation";
import { useDictationPrefs } from "./dictation-prefs";
import { formatHotkey, parseHotkey } from "./hotkey";

const PHASE_LABEL = {
  starting: "Starting…",
  listening: "Listening",
  downloading: "Downloading the speech model…",
  finishing: "Finishing…",
} as const;

/** The dictation key as shown (`⌥Space`), or `null` when it is off. */
const useHotkeyLabel = (): string | null => {
  const { hotkey } = useDictationPrefs();
  const parsed = hotkey === null ? null : parseHotkey(hotkey);
  return parsed === null ? null : formatHotkey(parsed);
};

/** The composer's mic button: starts a dictation into this composer, or stops the one running. */
export function DictationButton({ panelId, disabled }: { panelId: string | null; disabled?: boolean }) {
  const view = useDictation();
  const key = useHotkeyLabel();
  const mine = view.phase !== "idle" && view.purpose === "dictate" && view.panelId === panelId;
  const busyElsewhere = view.phase !== "idle" && !mine;
  const label = mine ? "Stop dictation" : "Dictate";
  // No recogniser here (a browser, a host's window): no button.
  if (!dictationAvailable()) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="dictation-button"
          data-state={mine ? view.phase : "idle"}
          aria-label={label}
          aria-pressed={mine}
          disabled={disabled === true || panelId === null || busyElsewhere || view.phase === "finishing"}
          className={cn("shrink-0", mine && "text-danger")}
          onClick={() => panelId !== null && toggleDictation(panelId)}
        >
          {mine ? <SquareIcon className="size-3.5 fill-current" /> : <MicIcon className="size-4" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {mine ? "Stop and insert the text" : key === null ? "Dictate" : `Dictate (hold ${key}, or tap to start and stop)`}
      </TooltipContent>
    </Tooltip>
  );
}

/** Five bars that follow the microphone's level; a static row when motion is reduced. */
const BARS = [
  { id: "b1", weight: 0.55 },
  { id: "b2", weight: 0.8 },
  { id: "b3", weight: 1 },
  { id: "b4", weight: 0.8 },
  { id: "b5", weight: 0.55 },
] as const;

function LevelMeter({ level }: { level: number }) {
  return (
    <span aria-hidden="true" className="flex h-3.5 items-center gap-[2px]">
      {BARS.map((bar) => (
        <span
          key={bar.id}
          className="w-[3px] rounded-full bg-danger transition-[height] duration-75 motion-reduce:transition-none"
          style={{ height: `${Math.round(20 + 80 * Math.min(1, level * bar.weight * 1.4))}%` }}
        />
      ))}
    </span>
  );
}

/**
 * Above the composer while a dictation of it runs: what it is doing, the live text (settled words
 * plain, unsure ones muted), and how to finish or drop it. A failure shows here too.
 */
export function DictationStrip({ panelId }: { panelId: string | null }) {
  const view = useDictation();
  const key = useHotkeyLabel();
  const mine = panelId !== null && view.purpose === "dictate" && view.panelId === panelId && view.phase !== "idle";
  const error =
    view.error !== null && view.error.purpose === "dictate" && view.error.panelId === panelId ? view.error.message : null;
  if (!mine && error === null) return null;
  if (!mine && error !== null) {
    return (
      <div
        role="alert"
        data-testid="dictation-error"
        className="absolute inset-x-0 bottom-full z-10 mb-2 flex items-start gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2 text-[13px] text-text shadow-lg"
      >
        <MicIcon className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden="true" />
        <span className="flex-1">{error}</span>
        <button
          type="button"
          aria-label="Dismiss"
          className="rounded-sm text-text-muted hover:text-text focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          onClick={dismissDictationError}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
    );
  }
  const phase = view.phase === "idle" ? "listening" : view.phase;
  const finishHint =
    view.mode === "hold" && key !== null ? `Release ${key} to insert` : key !== null ? `${key} or ■ to insert` : "■ to insert";
  return (
    <div
      data-testid="dictation-strip"
      data-phase={phase}
      className="absolute inset-x-0 bottom-full z-10 mb-2 flex flex-col gap-1 rounded-xl border border-border bg-surface-2 px-3 py-2 shadow-lg"
    >
      <div className="flex items-center gap-2 text-[12px] text-text-muted">
        {phase === "listening" ? <LevelMeter level={view.level} /> : <MicIcon className="size-3.5" aria-hidden="true" />}
        <span role="status" aria-live="polite" className="font-medium text-text">
          {PHASE_LABEL[phase]}
        </span>
        <span className="ml-auto truncate">
          {phase === "finishing" ? null : `${finishHint} · Esc to cancel`}
        </span>
      </div>
      {view.settled !== "" || view.volatile !== "" ? (
        <p data-testid="dictation-live" className="max-h-24 overflow-y-auto text-[13px] leading-5 text-text">
          {view.settled}
          {view.settled !== "" && view.volatile !== "" ? " " : null}
          <span className="text-text-muted">{view.volatile}</span>
        </p>
      ) : phase === "listening" ? (
        <p className="text-[13px] leading-5 text-text-muted">Speak now; the text goes into the composer for you to check.</p>
      ) : null}
    </div>
  );
}
