import { useCallback, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { useAppSettings } from "@/data/accounts";
import { useThreadMeta } from "@/data/store";
import { focusComposerIn } from "@/dock/dock-store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { findOutWhy, runAgain } from "./job-text";
import { useLeaving } from "./leaving";
import { say } from "./leaving-send";
import { shortReply, threadEnd } from "./next-step";
import { composerSuggestion } from "./suggestion";

const ICON: Readonly<Record<string, IconName>> = { "find-out-why": "search", "run-again": "retry" };

export interface NextStep {
  id: string;
  label: string;
  text: string;
}

/**
 * The ways on under a thread's last reply, by what that reply is about (`threadEnd`). Where the
 * agent asked something or a job failed, the reply it suggests itself comes first: sent at once
 * when the button reads all of it, put in the composer to read first when it had to be cut
 * ("…"). Without one, a failure the agent only reported offers to look into it or run it again, one
 * it already looked into only to run it again, and a question nothing: the composer answers it.
 */
export function useNextSteps(threadId: string, turn: TurnView): ReadonlyArray<NextStep> {
  const enabled = useAppSettings()?.chat.suggestNext ?? true;
  const move = useThreadMeta(threadId)?.move;
  // On its way: nobody to answer yet.
  const elsewhere = move !== undefined && move.state !== "moved";
  // One string for what is shown, so the thread's other events never render this again.
  const shown = useThreadSelector(
    threadId,
    useCallback(
      (view: ThreadView): string | null => {
        if (elsewhere || view.turns.at(-1)?.turnId !== turn.turnId) return null;
        const end = threadEnd(view.turns);
        if (end === null) return null;
        const reply = composerSuggestion(view, { enabled, running: false });
        if (reply !== null) return JSON.stringify([{ id: "reply", label: shortReply(reply), text: reply }]);
        if (end.about === "question") return null;
        const again = { id: "run-again", label: "Run it again", text: runAgain(end.job) };
        return JSON.stringify(end.lookedInto ? [again] : [{ id: "find-out-why", label: "Find out why", text: findOutWhy(end.job) }, again]);
      },
      [turn.turnId, enabled, elsewhere],
    ),
  );
  // One pressed, or written, is on its way to the thread's machine: it shows below, and these are answered.
  const answered = useLeaving(threadId).some((m) => m.failed === undefined);
  return useMemo(() => (shown === null || answered ? [] : (JSON.parse(shown) as ReadonlyArray<NextStep>)), [shown, answered]);
}

/** Their buttons, in the row of the turn's own (`TurnFoot`). */
export function NextSteps({ threadId, steps }: { threadId: string; steps: ReadonlyArray<NextStep> }) {
  const [sending, setSending] = useState(false);
  if (steps.length === 0) return null;
  return (
    <div data-testid="next-steps" className="contents">
      {steps.map((step, i) => (
        <Button
          key={step.id}
          size="sm"
          variant={i === 0 ? "primary" : "chip"}
          data-testid={`next-step-${step.id}`}
          className="max-w-full"
          title={step.id === "reply" ? step.text : undefined}
          disabled={sending}
          onClick={(e) => {
            const panel = step.label.endsWith("…") ? e.currentTarget.closest<HTMLElement>('[data-testid="chat-panel"]') : null;
            // The side panel's thread has no such composer: there it is sent, its whole text in the title.
            if (panel !== null && focusComposerIn(panel, { text: step.text })) return;
            setSending(true);
            void say(threadId, step.text).finally(() => setSending(false));
          }}
        >
          <Icon name={ICON[step.id] ?? "reply"} aria-hidden />
          <span className="truncate">{step.label}</span>
        </Button>
      ))}
    </div>
  );
}
