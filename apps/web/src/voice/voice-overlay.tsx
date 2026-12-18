import { useEffect, useRef, useState } from "react";
import { useThreadMeta } from "@/data/store";
import { useThreadSnapshot } from "@/data/use-thread";
import { Icon } from "@/components/ui/icon";
import { StatusDot, type StatusTone } from "@/components/ui/status";
import { cn } from "@/lib/utils";
import { useDictation } from "./dictation";
import { endVoiceMode, observeVoiceThread, releaseVoicePanel, toggleVoiceMute, useVoiceMode, type VoicePhase } from "./voice-mode";

/*
 * Voice mode's overlay (UI v3, ChatSlack `overlay=voice`): where the composer's input was, a
 * waveform, the state ("Listening", "Thinking", "Speaking", "Muted"), the live transcript (then
 * what was said, then the reply), and Mute and End. It also feeds the loop the chat's turns.
 */

/** The design's 28 bars, 3 px wide and 3 px apart, up to 42 px high in a 44 px row. */
const BARS = 28;
const BAR_MIN = 5;
const BAR_MAX = 42;
/** The resting shape (the design's), used while thinking and as the base of the others. */
const REST = [6, 10, 8, 14, 18, 12, 22, 16, 28, 34, 24, 38, 30, 42, 26, 36, 30, 22, 32, 18, 14, 20, 12, 8, 10, 6, 8, 5];
const SPEAK_TICK_MS = 140;

const STATE_LABEL: Record<VoicePhase | "muted", string> = {
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  muted: "Muted",
};
const STATE_TONE: Record<VoicePhase | "muted", StatusTone> = {
  listening: "running",
  thinking: "waiting",
  speaking: "info",
  muted: "neutral",
};

const reducedMotion = (): boolean =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Bar heights: the microphone's recent levels while listening, a moving shape while speaking. */
function useBars(phase: VoicePhase, muted: boolean, level: number): number[] {
  const history = useRef<number[]>(Array.from({ length: BARS }, () => 0));
  const [tick, setTick] = useState(0);
  const listening = phase === "listening" && !muted;
  useEffect(() => {
    if (!listening) return;
    history.current = [...history.current.slice(1), level];
  }, [level, listening]);
  useEffect(() => {
    if (phase !== "speaking" || reducedMotion()) return;
    const timer = setInterval(() => setTick((n) => n + 1), SPEAK_TICK_MS);
    return () => clearInterval(timer);
  }, [phase]);
  if (listening) return history.current.map((l, i) => Math.max(BAR_MIN, Math.round(BAR_MIN + l * (REST[i] ?? BAR_MIN) * 1.2)));
  if (phase === "speaking") {
    return REST.map((h, i) => Math.min(BAR_MAX, Math.max(BAR_MIN, Math.round(h * (0.55 + 0.45 * Math.abs(Math.sin((tick + i) * 0.7)))))));
  }
  return REST.map((h) => Math.max(BAR_MIN, Math.round(h / 3)));
}

export function VoiceOverlay({ panelId, threadId }: { panelId: string; threadId: string }) {
  const voice = useVoiceMode();
  const dictation = useDictation();
  const meta = useThreadMeta(threadId);
  const view = useThreadSnapshot(threadId);
  const status = meta?.status;

  // The loop reads the chat's turns as the panel holds them.
  useEffect(() => {
    observeVoiceThread(threadId, view.turns, status);
  }, [threadId, view.turns, status]);
  // The panel or its chat going away ends voice mode with it.
  useEffect(() => () => releaseVoicePanel(panelId), [panelId]);
  // Esc ends it (while listening, dictation's own Esc handler cancels first, which ends it too).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      endVoiceMode();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const state = voice.muted && voice.phase === "listening" ? "muted" : voice.phase;
  const mine = dictation.purpose === "voice" && dictation.panelId === panelId && dictation.phase !== "idle";
  const bars = useBars(voice.phase, voice.muted, mine ? dictation.level : 0);
  const live = mine ? { settled: dictation.settled, volatile: dictation.volatile } : { settled: "", volatile: "" };

  let line: React.ReactNode;
  if (state === "listening") {
    line =
      live.settled === "" && live.volatile === "" ? (
        <span className="text-s3-muted">Go ahead, I'm listening.</span>
      ) : (
        <>
          {live.settled}
          {live.settled !== "" && live.volatile !== "" ? " " : null}
          <span className="text-s3-muted">{live.volatile}</span>
        </>
      );
  } else if (state === "muted") {
    line = <span className="text-s3-muted">The microphone is off.</span>;
  } else if (state === "thinking") {
    line = voice.said;
  } else {
    line = voice.reply;
  }

  return (
    <div
      data-testid="voice-overlay"
      data-state={state}
      role="region"
      aria-label="Voice mode"
      className="flex flex-col items-center gap-3 rounded-2xl bg-surface px-5 pt-5.5 pb-4.5 shadow-hairline"
    >
      <div data-testid="voice-waveform" aria-hidden="true" className="flex h-11 items-center gap-0.75">
        {bars.map((h, i) => (
          <span
            // The bars are positions, not items: their index is their identity.
            key={i}
            className={cn(
              "w-0.75 rounded-xs transition-[height] duration-100",
              i >= 8 && i < 21 && state !== "muted" && state !== "thinking" ? "bg-text" : "bg-text/30",
            )}
            style={{ height: `${h}px` }}
          />
        ))}
      </div>
      <span data-testid="voice-state" aria-live="polite" className="inline-flex items-center gap-1.5 text-ui-xs text-s3-muted">
        <StatusDot tone={STATE_TONE[state]} />
        {STATE_LABEL[state]}
      </span>
      <p data-testid="voice-transcript" className="m-0 line-clamp-3 max-w-full text-center text-ui-dialog text-text">
        {line}
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          data-testid="voice-mute"
          aria-label={voice.muted ? "Unmute" : "Mute"}
          aria-pressed={voice.muted}
          title={voice.muted ? "Unmute" : "Mute"}
          onClick={toggleVoiceMute}
          className="flex size-9 items-center justify-center rounded-full text-text shadow-hairline hover:bg-s3-fill"
        >
          <Icon name={voice.muted ? "micOff" : "mic"} size="sm" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="voice-end"
          onClick={() => endVoiceMode()}
          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-text px-4 text-ui-sm font-medium text-bg hover:bg-text/90"
        >
          <Icon name="close" size="auto" className="size-3" aria-hidden="true" />
          End
        </button>
      </div>
    </div>
  );
}

/** Why voice mode ended, on the chat it ran in. */
export function VoiceNotice({ panelId }: { panelId: string | null }) {
  const voice = useVoiceMode();
  if (voice.notice === null || voice.notice.panelId !== panelId) return null;
  return (
    <p data-testid="voice-notice" role="status" className="m-0 mb-2 px-1 text-ui-xs text-text-muted">
      {voice.notice.text}
    </p>
  );
}
