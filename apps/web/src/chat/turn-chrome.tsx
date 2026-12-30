import type { AgentId } from "@aftermath/contracts";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import type { PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { OVERLAY_ROOT_ID } from "@/components/ui/overlay-root";
import { type ReactNode, useEffect, useState } from "react";
import { useNow } from "@/lib/use-now";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { Kbd } from "@/components/ui/kbd";
import { Elapsed, LiveWords } from "./live-words";
import { useFoldChoice } from "./turn-steps";
import { SwapIcon } from "@/components/ui/swap-icon";

/*
 * The turn's chrome around its parts: the live line while it runs (the mark at work, what the
 * agent is doing, for how long), when it ended, and the copy action under each message.
 */

/**
 * When this window first saw each turn running: the clock's start where the turn's own start is
 * not comparable (a remote window, whose clock is not the host's) or not known. A module map (not
 * component state) keeps it across a remount of the turn.
 */
const firstSeenRunning = new Map<string, number>();
const MOST_SEEN = 200;

const SECOND_MS = 1000;

export function useElapsed(turnId: string, startedAt: number | undefined): number {
  // Read (and first written) once per mount, not on every render.
  const [seen] = useState(() => {
    const at = firstSeenRunning.get(turnId) ?? Date.now();
    firstSeenRunning.set(turnId, at);
    // Steps and tasks count here too and nobody forgets those: the oldest go.
    if (firstSeenRunning.size > MOST_SEEN) firstSeenRunning.delete(firstSeenRunning.keys().next().value!);
    return at;
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), SECOND_MS);
    return () => clearInterval(timer);
  }, []);
  return now - (startedAt ?? seen);
}

/**
 * The running turn's one live line: the agent's logo, breathing, what it is doing now in plain words
 * (`label`) and how long the turn has run. Pressed, it opens what was done so far (`steps`). The way to
 * stop it (`onStop`; the composer's button and Esc do the same) shows at the far end once pointed at. While
 * it waits for the owner (`waiting`) it says for what, in amber, and the logo is still.
 * Testids `turn-running` / `turn-activity` are the ones e2e reads.
 */
export function TurnRunning({ turnId, agent, startedAt, label, waiting, steps, onStop, onCancel }: { turnId: string; agent: AgentId; startedAt?: number; label: string; waiting?: string | undefined; steps?: ReactNode; onStop?: () => void; /** In place of Stop, for what has not begun. */ onCancel?: (() => void) | undefined }) {
  const elapsed = useElapsed(turnId, startedAt);
  const [open = false, setOpen] = useFoldChoice(`${turnId}:live`);
  const able = steps !== undefined && steps !== null;
  const line = (
    <>
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        <BrandLogo id={agentLogoId(agent)} size="md" className={waiting === undefined ? "am-breathe" : "opacity-55"} />
      </span>
      <span data-testid={waiting === undefined ? "turn-activity" : "turn-awaiting-approval"} className={cn("flex min-w-0 items-center gap-1.5", waiting !== undefined && "text-status-waiting")}>
        <LiveWords label={waiting ?? label} />
      </span>
      {/* Hidden from assistive tech: the line sits in the conversation's live log, and a clock
          re-rendered every second would be announced every second. The activity label speaks. */}
      <span data-testid="turn-elapsed" aria-hidden="true" className="-ml-0.5 shrink-0 text-ui-sm text-text-muted tabular-nums">
        <Elapsed ms={elapsed} />
      </span>
    </>
  );
  return (
    <Collapsible open={able && open} onOpenChange={setOpen} data-testid="turn-running" className="group/live not-prose w-full min-w-0">
      <div className="flex h-7 min-w-0 items-center gap-2.5 text-ui-md text-text">
        {able ? (
          <CollapsibleTrigger data-testid="turn-steps-live" className="-mx-1 flex h-7 min-w-0 items-center gap-2.5 rounded-sm px-1 outline-none focus-visible:ring-1 focus-visible:ring-ring">
            {line}
            <Icon name="chevronRight" size="sm" aria-hidden className="-ml-1 shrink-0 text-text-muted transition-transform duration-(--motion-fast) group-data-[state=open]/live:rotate-90" />
          </CollapsibleTrigger>
        ) : (
          line
        )}
        {onStop === undefined ? null : (
          <span className="ml-auto flex shrink-0 opacity-0 transition-opacity duration-(--motion-fast) group-hover/live:opacity-100 focus-within:opacity-100">
            <StopTurn onStop={onStop} />
          </span>
        )}
        {onCancel === undefined ? null : <StopTurn onStop={onCancel} label="Cancel" testId="thread-move-cancel" />}
      </div>
      <CollapsibleContent className="pt-2">{steps}</CollapsibleContent>
    </Collapsible>
  );
}

/** The way to stop the turn (Esc does the same). */
export function StopTurn({ onStop, label = "Stop", testId = "turn-stop" }: { onStop: () => void; label?: string; testId?: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      className="ml-auto flex h-6 shrink-0 items-center gap-1.5 rounded-sm text-ui-sm text-text-muted outline-none transition-colors duration-(--motion-fast) hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
      onClick={onStop}
    >
      <Kbd aria-hidden="true" className="h-4 border-0 bg-s3-fill px-1.25 text-inherit">
        esc
      </Kbd>
      {label}
    </button>
  );
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "now", "6m ago", "3h ago", then the day. */
export const agoText = (at: number, now: number): string => {
  const ms = now - at;
  if (ms < MINUTE_MS) return "now";
  if (ms < HOUR_MS) return `${Math.floor(ms / MINUTE_MS)}m ago`;
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)}h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** When the turn ended, in words that stay true. Only a recent one keeps a clock: an old one's change with the day. */
export const useAgo = (at: number | undefined): string | null => {
  const [mounted] = useState(() => Date.now());
  const now = useNow(at !== undefined && mounted - at < DAY_MS);
  return at === undefined ? null : agoText(at, now);
};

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
export const announceCopy = (words: string): void => {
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
        "inline-flex size-6.5 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-1 focus-visible:ring-ring",
        className,
      )}
    >
      <SwapIcon
        name={result === "copied" ? "check" : result === "failed" ? "close" : "copy"}
        size="sm"
        className={result === "copied" ? "text-ok" : result === "failed" ? "text-danger" : undefined}
        aria-hidden
      />
    </button>
  );
}

/** The agent's prose in a turn, as the owner would paste it: its own text parts, in order (not a subagent's). */
export const assistantText = (parts: readonly PartView[]): string =>
  parts
    .flatMap((p) => (p.kind === "text" && p.parent === undefined && p.text.trim() !== "" ? [p.text.trim()] : []))
    .join("\n\n");
