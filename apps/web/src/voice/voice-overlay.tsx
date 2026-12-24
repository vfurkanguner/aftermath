import { useEffect, useState } from "react";
import { useThreadMeta } from "@/data/store";
import { useThreadSnapshot } from "@/data/use-thread";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { agentName } from "@/shell/sidebar-details";
import { useDictation } from "./dictation";
import { spokenLine } from "./spoken-lines";
import { endVoiceMode, interruptVoice, observeVoiceThread, releaseVoicePanel, toggleVoiceMute, useVoiceMode, type VoicePhase } from "./voice-mode";
import { VoiceSphere } from "./voice-sphere";

/*
 * Voice mode's overlay (Voice-mode*.dc.html): where the composer was, a sphere that moves with the
 * voice, the words (what is heard, what was said, then the reply as it is read), and under them the
 * state, Mute and End, and the key that helps. It also feeds the loop the thread's turns.
 */

/** Seconds since `key` last changed. */
function useSecondsIn(key: string): number {
  const [at, setAt] = useState({ key, seconds: 0 });
  useEffect(() => {
    const start = Date.now();
    setAt({ key, seconds: 0 });
    const timer = setInterval(() => setAt({ key, seconds: Math.floor((Date.now() - start) / 1000) }), 500);
    return () => clearInterval(timer);
  }, [key]);
  return at.key === key ? at.seconds : 0;
}

const stateText = (state: VoicePhase | "muted", agent: string, seconds: number): string =>
  state === "listening" ? "Listening" : state === "muted" ? "Muted" : state === "thinking" ? `Working · ${seconds}s` : `${agent} is speaking`;

const ROUND = "flex size-11 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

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
  // Space interrupts a reply; Esc ends it (while listening, dictation's own Esc handler cancels first, which ends it too).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        endVoiceMode();
      } else if (e.key === " " && !(e.target instanceof HTMLElement && e.target.closest("button, a, input, textarea, [contenteditable]") !== null)) {
        // Space cuts the reply short; elsewhere it stays the page's own.
        e.preventDefault();
        interruptVoice();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const state = voice.muted && voice.phase === "listening" ? "muted" : voice.phase;
  const mine = dictation.purpose === "voice" && dictation.panelId === panelId && dictation.phase !== "idle";
  const seconds = useSecondsIn(`${state}:${voice.reply}`);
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
    const read = spokenLine(voice.reply, seconds);
    line = (
      <>
        {read.now} <span className="text-s3-muted">{read.next}</span>
      </>
    );
  }

  return (
    <div
      data-testid="voice-overlay"
      data-state={state}
      role="region"
      aria-label="Voice mode"
      className="flex flex-col items-center pb-2.5"
    >
      <VoiceSphere state={state} level={mine ? dictation.level : 0} />
      <p data-testid="voice-transcript" className="mt-5 mb-0 line-clamp-3 max-w-140 text-center text-ui-moment font-medium text-text">
        {line}
      </p>
      <div className="mt-8 flex w-full items-center justify-between gap-3 text-ui-base text-text-muted">
        {/* The seconds count on screen only: what is announced is the state's own word. */}
        <span data-testid="voice-state" className="min-w-0 flex-1 truncate tabular-nums">
          {stateText(state, agentName(meta?.agent ?? "claude"), seconds)}
        </span>
        <span role="status" className="sr-only">
          {state === "thinking" ? "Working" : stateText(state, agentName(meta?.agent ?? "claude"), 0)}
        </span>
        <div className="flex gap-2.5">
          <button
            type="button"
            data-testid="voice-mute"
            aria-label={voice.muted ? "Unmute" : "Mute"}
            aria-pressed={voice.muted}
            title={voice.muted ? "Unmute" : "Mute"}
            onClick={toggleVoiceMute}
            className={cn(ROUND, "bg-s3-fill text-text hover:bg-s3-fill-2")}
          >
            <Icon name={voice.muted ? "micOff" : "mic"} size="md" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="voice-end"
            aria-label="End voice mode"
            title="End voice mode"
            onClick={() => endVoiceMode()}
            className={cn(ROUND, "bg-text text-bg hover:bg-text/90")}
          >
            <Icon name="close" size="md" aria-hidden="true" />
          </button>
        </div>
        <span className="flex min-w-0 flex-1 justify-end">
          {state === "speaking" ? (
            <button type="button" data-testid="voice-interrupt" onClick={interruptVoice} className="truncate rounded-sm outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60">
              Space to interrupt
            </button>
          ) : (
            <span className="truncate">Esc to end</span>
          )}
        </span>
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
