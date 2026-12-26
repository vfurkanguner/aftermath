import { NIGHT_COPY } from "@aftermath/contracts";
import { useMoves } from "@/chat/use-moves";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { openThread } from "@/dock/dock-store";
import { useCloudBilling } from "@/machines/cloud-billing";
import { type MorningRow, morningOf, usedLine } from "./night";
import { markMorningSeen, useNight } from "./night-store";
import { NightList, NightRow } from "./night-rows";

/*
 * Home, when the Mac is opened again (Cloud-morning-1-home, -2-back.dc.html): what the threads that
 * went to the cloud came to, what needs an answer first. In place of the recent threads.
 */

const COPY = NIGHT_COPY.morning;

/** What the morning has to say; null: nothing, Home shows the recent threads. */
export function useMorning(): ReturnType<typeof morningOf> {
  const { night } = useNight();
  const moves = useMoves();
  return morningOf(night, moves);
}

export function Morning({ morning }: { readonly morning: NonNullable<ReturnType<typeof morningOf>> }) {
  const { night } = useNight();
  const billing = useCloudBilling();
  const left = billing?.packages.find((p) => p.hostId === night?.hostId)?.hoursLeft ?? null;
  const used = usedLine(night?.hoursLeft ?? null, left);
  return (
    <section data-testid="home-morning" aria-label={COPY.title} className="mt-10 flex w-full flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3 text-ui-sm text-text-muted">
        <h3 className="text-ui-base font-semibold text-text">{COPY.title}</h3>
        <span data-testid="home-morning-note">{morning.returning ? COPY.returning : used}</span>
      </div>
      <NightList>
        {morning.rows.map((row) => (
          <Row key={row.thread.threadId} row={row} returning={morning.returning} hostId={night?.hostId ?? ""} />
        ))}
      </NightList>
    </section>
  );
}

function Row({ row, returning, hostId }: { readonly row: MorningRow; readonly returning: boolean; readonly hostId: string }) {
  const { thread, state } = row;
  // Looked at: its line has done its work.
  const open = () => {
    if (state !== "working") markMorningSeen(thread.threadId);
    openThread(row.openId, thread.projectId);
  };
  const line = returning && state === "back" ? COPY.here : returning && state === "asking" ? COPY.waits : row.line;
  const there = window.aftermathShell?.openRemoteWindow;
  return (
    <NightRow thread={thread} line={line} percent={row.percent} needs={state === "asking" && !returning} state={state}>
      {state === "asking" ? (
        <Button type="button" size="sm" data-testid="morning-answer" onClick={() => (there === undefined ? open() : void there(hostId))}>
          {COPY.answer}
        </Button>
      ) : returning && state === "back" ? (
        <Icon name="success" weight="fill" size="lg" aria-hidden="true" />
      ) : (
        <Button type="button" variant="secondary" size="sm" data-testid="morning-review" onClick={open}>
          {state === "ready" || state === "back" ? COPY.review : COPY.open}
        </Button>
      )}
    </NightRow>
  );
}
