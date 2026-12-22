import type { PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { OVERLAY_ROOT_ID } from "@/components/ui/overlay-root";
import { useEffect, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { isShellPart, type ToolPart } from "./tool-row";
import { Icon } from "@/components/ui/icon";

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
      <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-3.5 text-text" />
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
 * One polite status line for every copy action, made on first use inside the overlay root (so it
 * sits in `<main>`, never outside a landmark), instead of an empty live region per message.
 * Emptied first, so the same words twice in a row are still spoken.
 */
let copyAnnouncer: HTMLElement | null = null;
const announceCopy = (words: string): void => {
  if (copyAnnouncer === null || !copyAnnouncer.isConnected) {
    copyAnnouncer = document.createElement("div");
    copyAnnouncer.setAttribute("role", "status");
    copyAnnouncer.dataset.testid = "copy-announcer";
    copyAnnouncer.className = "sr-only";
    (document.getElementById(OVERLAY_ROOT_ID) ?? document.body).append(copyAnnouncer);
  }
  const el = copyAnnouncer;
  el.textContent = "";
  requestAnimationFrame(() => {
    el.textContent = words;
  });
};

/**
 * Copies `text`. The icon turns into a check (or a cross when the clipboard refuses, e.g. the
 * window lost focus) for a moment, and the shared status line says the same to assistive tech.
 */
export function CopyAction({
  text,
  label,
  className,
  testId = "message-copy",
}: {
  text: string;
  label: string;
  className?: string;
  testId?: string;
}) {
  const [result, setResult] = useState<CopyResult>("idle");
  useEffect(() => {
    if (result === "idle") return;
    const t = setTimeout(() => setResult("idle"), RESULT_MS);
    return () => clearTimeout(t);
  }, [result]);
  const said = result === "idle" ? label : RESULT_TEXT[result];
  const settle = (next: Exclude<CopyResult, "idle">): void => {
    setResult(next);
    announceCopy(RESULT_TEXT[next]);
  };
  return (
    <button
      type="button"
      data-testid={testId}
      data-result={result}
      aria-label={said}
      title={said}
      onClick={() => {
        // A missing clipboard throws instead of rejecting: both end as "Could not copy".
        Promise.resolve()
          .then(() => navigator.clipboard.writeText(text))
          .then(
            () => settle("copied"),
            () => settle("failed"),
          );
      }}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      {result === "copied" ? (
        <Icon name="check" size="sm" className="text-ok" aria-hidden />
      ) : result === "failed" ? (
        <Icon name="close" size="sm" className="text-danger" aria-hidden />
      ) : (
        <Icon name="copy" size="sm" aria-hidden />
      )}
    </button>
  );
}

/** The agent's prose in a turn, as the owner would paste it: its own text parts, in order (not a subagent's). */
export const assistantText = (parts: readonly PartView[]): string =>
  parts
    .flatMap((p) => (p.kind === "text" && p.parent === undefined && p.text.trim() !== "" ? [p.text.trim()] : []))
    .join("\n\n");

/** The tools that start a subagent: Claude Code's `Agent` (formerly `Task`). */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** A tool call that started a subagent, whose steps are grouped under it. */
export const isSubagentPart = (part: PartView): part is ToolPart => part.kind === "tool" && SUBAGENT_TOOLS.has(part.name);

/** The subagent a part belongs to (its starting tool call's id), if any. */
const parentOf = (part: PartView): string | undefined =>
  part.kind === "text" || part.kind === "reasoning" || part.kind === "tool" ? part.parent : undefined;

export type PartSegment =
  | { kind: "part"; part: PartView; index: number }
  | { kind: "commands"; parts: ToolPart[]; firstIndex: number }
  | { kind: "subagent"; part: ToolPart; index: number; children: PartSegment[]; steps: number };

/**
 * The turn's parts as drawn, one level at a time: a subagent's own parts (`parent` set) go under
 * the tool call that started it, recursively; a part whose subagent call is not in the turn stays
 * at the top. On each level every run of two or more consecutive shell commands folds into one.
 * `index` is the part's place in the whole turn (the streaming part is the turn's last).
 */
export const segmentParts = (parts: readonly PartView[]): PartSegment[] => {
  // A part nests only under a subagent call that comes before it in the turn: anything else (an
  // unknown parent, a call of another name, a loop) stays at the top, so no step is ever hidden.
  const subagentCalls = new Set<string>();
  const byParent = new Map<string | undefined, number[]>();
  parts.forEach((part, index) => {
    const parent = parentOf(part);
    const key = parent !== undefined && subagentCalls.has(parent) ? parent : undefined;
    if (isSubagentPart(part)) subagentCalls.add(part.toolCallId);
    const list = byParent.get(key);
    if (list === undefined) byParent.set(key, [index]);
    else list.push(index);
  });
  const level = (parent: string | undefined, seen: ReadonlySet<string>): PartSegment[] => {
    const indices = byParent.get(parent) ?? [];
    const out: PartSegment[] = [];
    let k = 0;
    while (k < indices.length) {
      const i = indices[k]!;
      const part = parts[i]!;
      if (isShellPart(part)) {
        const run: ToolPart[] = [];
        let j = k;
        while (j < indices.length && isShellPart(parts[indices[j]!]!)) run.push(parts[indices[j++]!] as ToolPart);
        if (run.length >= 2) {
          out.push({ kind: "commands", parts: run, firstIndex: i });
          k = j;
          continue;
        }
      }
      // A call never nests inside itself (a malformed parent loop is drawn flat).
      if (isSubagentPart(part) && !seen.has(part.toolCallId)) {
        const children = level(part.toolCallId, new Set([...seen, part.toolCallId]));
        const steps = (byParent.get(part.toolCallId) ?? []).filter((c) => parts[c]!.kind === "tool").length;
        out.push({ kind: "subagent", part, index: i, children, steps });
      } else {
        out.push({ kind: "part", part, index: i });
      }
      k += 1;
    }
    return out;
  };
  return level(undefined, new Set());
};
