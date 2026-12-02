import type { PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { AftermathMark } from "./aftermath-mark";
import { isShellPart, type ToolPart } from "./tool-row";

/*
 * The turn's chrome around its parts: the live line while it runs (the mark at work, what the
 * agent is doing, for how long), the copy action under each message, and the folding of a run of
 * shell commands into one group.
 */

/**
 * When this window first saw each turn running. The stored turn has no start time, so the clock
 * starts here; a module map (not component state) keeps it across a remount of the turn (a
 * virtualised list, a re-shown panel). A window opened mid-turn counts from when it opened.
 */
const firstSeenRunning = new Map<string, number>();

const SECOND_MS = 1000;

export const formatElapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / SECOND_MS));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
};

function useElapsed(turnId: string): number {
  // Read (and first written) once per mount, not on every render.
  const [started] = useState(() => {
    const at = firstSeenRunning.get(turnId) ?? Date.now();
    firstSeenRunning.set(turnId, at);
    return at;
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), SECOND_MS);
    return () => clearInterval(timer);
  }, []);
  return now - started;
}

/**
 * The running turn's one live line: the mark at work, what the agent is doing now (`label`), and
 * how long the turn has run. Testids `turn-running` / `turn-activity` are the ones e2e reads.
 */
export function TurnRunning({ turnId, label, children }: { turnId: string; label?: string; children?: React.ReactNode }) {
  const elapsed = useElapsed(turnId);
  return (
    <div data-testid="turn-running" className="flex items-center gap-2.5 text-text-muted">
      <AftermathMark animated className="h-4 w-[23px] text-text" />
      {children ?? <span data-testid="turn-activity">{label}</span>}
      {/* Hidden from assistive tech: the line sits in the conversation's live log, and a clock
          re-rendered every second would be announced every second. The activity label speaks. */}
      <span data-testid="turn-elapsed" aria-hidden="true" className="font-mono text-xs tabular-nums">
        {formatElapsed(elapsed)}
      </span>
    </div>
  );
}

/** Forget a finished turn's start, so the map holds only turns still running somewhere. */
export const forgetTurnStart = (turnId: string): void => {
  firstSeenRunning.delete(turnId);
};

const RESULT_MS = 1500;

type CopyResult = "idle" | "copied" | "failed";

const RESULT_TEXT: Record<Exclude<CopyResult, "idle">, string> = { copied: "Copied", failed: "Could not copy" };

/**
 * Copies `text`. The icon turns into a check (or a cross when the clipboard refuses, e.g. the
 * window lost focus) for a moment, and a polite status line says the same to assistive tech.
 * `tabbable={false}` keeps a hover-only copy out of the tab order, so a long thread is not
 * padded with one invisible stop per message.
 */
export function CopyAction({
  text,
  label,
  className,
  tabbable = true,
}: {
  text: string;
  label: string;
  className?: string;
  tabbable?: boolean;
}) {
  const [result, setResult] = useState<CopyResult>("idle");
  useEffect(() => {
    if (result === "idle") return;
    const t = setTimeout(() => setResult("idle"), RESULT_MS);
    return () => clearTimeout(t);
  }, [result]);
  const said = result === "idle" ? label : RESULT_TEXT[result];
  return (
    <>
      <button
        type="button"
        data-testid="message-copy"
        data-result={result}
        aria-label={said}
        title={said}
        tabIndex={tabbable ? undefined : -1}
        onClick={() => {
          navigator.clipboard.writeText(text).then(
            () => setResult("copied"),
            () => setResult("failed"),
          );
        }}
        className={cn(
          "inline-flex size-6 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-1 focus-visible:ring-ring",
          className,
        )}
      >
        {result === "copied" ? (
          <CheckIcon className="size-3.5 text-ok" aria-hidden />
        ) : result === "failed" ? (
          <XIcon className="size-3.5 text-danger" aria-hidden />
        ) : (
          <CopyIcon className="size-3.5" aria-hidden />
        )}
      </button>
      <span role="status" className="sr-only">
        {result === "idle" ? "" : RESULT_TEXT[result]}
      </span>
    </>
  );
}

/** The agent's prose in a turn, as the owner would paste it: its text parts, in order. */
export const assistantText = (parts: readonly PartView[]): string =>
  parts
    .flatMap((p) => (p.kind === "text" && p.text.trim() !== "" ? [p.text.trim()] : []))
    .join("\n\n");

export type PartSegment =
  | { kind: "part"; part: PartView; index: number }
  | { kind: "commands"; parts: ToolPart[]; firstIndex: number };

/** The turn's parts with every run of two or more consecutive shell commands folded into one. */
export const segmentParts = (parts: readonly PartView[]): PartSegment[] => {
  const out: PartSegment[] = [];
  let i = 0;
  while (i < parts.length) {
    const part = parts[i]!;
    if (isShellPart(part)) {
      let j = i;
      const run: ToolPart[] = [];
      while (j < parts.length && isShellPart(parts[j]!)) run.push(parts[j++] as ToolPart);
      if (run.length >= 2) {
        out.push({ kind: "commands", parts: run, firstIndex: i });
        i = j;
        continue;
      }
    }
    out.push({ kind: "part", part, index: i });
    i += 1;
  }
  return out;
};
