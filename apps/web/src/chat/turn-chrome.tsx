import type { PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon } from "lucide-react";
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
  const started = firstSeenRunning.get(turnId) ?? Date.now();
  if (!firstSeenRunning.has(turnId)) firstSeenRunning.set(turnId, started);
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
      <span data-testid="turn-elapsed" className="font-mono text-xs tabular-nums">
        {formatElapsed(elapsed)}
      </span>
    </div>
  );
}

/** Forget a finished turn's start, so the map holds only turns still running somewhere. */
export const forgetTurnStart = (turnId: string): void => {
  firstSeenRunning.delete(turnId);
};

const COPIED_MS = 1500;

/** Copies `text`; the icon turns into a check for a moment so the copy is seen to have happened. */
export function CopyAction({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      data-testid="message-copy"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(true));
      }}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      {copied ? <CheckIcon className="size-3.5 text-ok" aria-hidden /> : <CopyIcon className="size-3.5" aria-hidden />}
    </button>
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
