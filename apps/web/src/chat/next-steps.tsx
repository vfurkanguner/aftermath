import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { useAppSettings } from "@/data/accounts";
import { send, useThreadMeta } from "@/data/store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { findOutWhy, runAgain } from "./job-text";
import { threadEnd } from "./next-step";
import { composerSuggestion } from "./suggestion";

/**
 * The ways on under a thread's last reply, by what that reply is about (`threadEnd`). Where the
 * agent asked something or a job failed, the reply it suggests itself comes first, sent as it
 * reads. Without one, a failure the agent only reported offers to look into it or run it again, one
 * it already looked into only to run it again, and a question nothing: the composer answers it.
 */
export function NextSteps({ threadId, turn }: { threadId: string; turn: TurnView }) {
  const enabled = useAppSettings()?.chat.suggestNext ?? true;
  const elsewhere = useThreadMeta(threadId)?.move !== undefined;
  // One string for what is shown, so the thread's other events never render this again.
  const shown = useThreadSelector(
    threadId,
    useCallback(
      (view: ThreadView): string | null => {
        if (elsewhere || view.turns.at(-1)?.turnId !== turn.turnId) return null;
        const end = threadEnd(view.turns);
        if (end === null) return null;
        const reply = composerSuggestion(view, { enabled, running: false });
        if (reply !== null) return JSON.stringify([{ id: "reply", label: reply, text: reply }]);
        if (end.about === "question") return null;
        const again = { id: "run-again", label: "Run it again", text: runAgain(end.job) };
        return JSON.stringify(end.lookedInto ? [again] : [{ id: "find-out-why", label: "Find out why", text: findOutWhy(end.job) }, again]);
      },
      [turn.turnId, enabled, elsewhere],
    ),
  );
  const [sending, setSending] = useState(false);
  if (shown === null) return null;
  const steps = JSON.parse(shown) as ReadonlyArray<{ id: string; label: string; text: string }>;
  return (
    <div data-testid="next-steps" className="mt-2 flex flex-wrap gap-2">
      {steps.map((step, i) => (
        <Button
          key={step.id}
          size="sm"
          variant={i === 0 ? "primary" : "chip"}
          data-testid={`next-step-${step.id}`}
          className="max-w-full"
          title={step.id === "reply" ? step.text : undefined}
          disabled={sending}
          onClick={() => {
            setSending(true);
            void send(threadId, step.text).finally(() => setSending(false));
          }}
        >
          <span className="truncate">{step.label}</span>
        </Button>
      ))}
    </div>
  );
}
