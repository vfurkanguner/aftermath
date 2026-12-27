import { MAC_BUSY_COPY } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import type { ThreadView } from "@/data/thread-view";
import { useThreadLease, useThreadSelector } from "@/data/use-thread";
import { useCloudFrom } from "@/machines/cloud-promo";
import { type CloudAsk, connectAgentsOn, openCloudWindow } from "@/machines/cloud-setup";
import { usesSimulator } from "@/night/night";
import { openNightChoice } from "@/night/night-store";
import { busyLine, canRunFewer, fewerCards, type MacBusy, quietMacBusy } from "./mac-busy";
import type { MoveRow } from "./move-targets";
import { fill } from "./moves";

const COPY = MAC_BUSY_COPY;

/** Tells whether a thread's turn drives the simulator on this Mac: such a thread cannot go. */
function SimulatorProbe({ threadId, onUses }: { readonly threadId: string; readonly onUses: (threadId: string, uses: boolean) => void }) {
  useThreadLease(threadId);
  const uses = useThreadSelector(threadId, (v: ThreadView) => usesSimulator(v.turns.at(-1)?.parts ?? []));
  const told = useRef(onUses);
  told.current = onUses;
  useEffect(() => told.current(threadId, uses), [threadId, uses]);
  return null;
}

/** On top of the machine menu while agents slow this Mac: what does, and what can be done. */
export function MacBusyOffer({ busy, rows, onDone }: { readonly busy: MacBusy; readonly rows: ReadonlyArray<MoveRow> | null; readonly onDone: () => void }) {
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const clouds = rows?.filter((r) => r.cloud) ?? [];
  const setup = clouds.some((r) => r.setup === true);
  const ready = clouds.some((r) => r.target?.how === "move");
  const sleeping = clouds.flatMap((r) => (r.target?.how === "wake" ? [r.target.hostId] : []))[0];
  // A host that can't take work now is nothing to offer; until the list is here, the button waits.
  const takes = rows === null || setup || ready || sleeping !== undefined;
  const from = useCloudFrom(setup);
  const free = busy.goes.filter((t) => !pinned.has(t.id)).length;
  const goes = takes ? free : 0;
  const fewer = canRunFewer(busy);

  const move = () => {
    onDone();
    const ask: CloudAsk = { project: null, text: "", start: openNightChoice };
    if (ready) openNightChoice();
    // Its window wakes a sleeping host, then goes on to the choice.
    else if (sleeping !== undefined) connectAgentsOn(sleeping, ask);
    else openCloudWindow({ ask });
  };
  const runFewer = async () => {
    setSaving(true);
    const now = await call((c) => c.GetBoardSettings({}));
    const n = now.ok ? fewerCards(busy.boardRuns, now.value.maxRunning) : null;
    const r = n === null ? now : await call((c) => c.SetBoardSettings({ maxRunning: n }));
    setSaving(false);
    if (!r.ok || n === null) return pushNoticeToast("The board's limit was not changed");
    quietMacBusy("fewer");
    pushNoticeToast(n === 1 ? COPY.fewerDoneOne : fill(COPY.fewerDone, { n: String(n) }), "done");
    onDone();
  };

  return (
    <section data-testid="mac-busy" data-autofocus="" tabIndex={-1} aria-label={COPY.label} className="outline-hidden relative m-1.5 mb-0 flex shrink-0 flex-col rounded-lg bg-status-warning-bg p-3">
      {busy.goes.map((t) => (
        <SimulatorProbe
          key={t.id}
          threadId={t.id}
          onUses={(id, uses) => setPinned((s) => (s.has(id) === uses ? s : new Set(uses ? [...s, id] : [...s].filter((x) => x !== id))))}
        />
      ))}
      <span className="pr-6 text-ui-base font-medium text-text">{busy.agents === 1 ? COPY.one : fill(COPY.many, { n: String(busy.agents) })}</span>
      <span data-testid="mac-busy-line" className="mt-0.5 text-ui-sm text-text-muted">
        {busyLine({ agents: busy.agents, goes, simulator: busy.goes.length - free, cards: busy.cards, away: !takes && free > 0, from: setup ? from : null })}
      </span>
      {goes > 0 || fewer ? (
        <span className="mt-2.5 flex items-center gap-2">
          {goes > 0 ? (
            <Button type="button" size="sm" data-testid="mac-busy-move" disabled={rows === null} onClick={move}>
              {COPY.move}
            </Button>
          ) : null}
          {fewer ? (
            <Button type="button" variant="secondary" size="sm" data-testid="mac-busy-fewer" disabled={saving} onClick={() => void runFewer()}>
              {COPY.fewer}
            </Button>
          ) : null}
        </span>
      ) : null}
      <button
        type="button"
        data-testid="mac-busy-dismiss"
        aria-label={COPY.dismiss}
        title={COPY.dismiss}
        onClick={() => {
          quietMacBusy("dismissed");
          onDone();
        }}
        className="absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-s3-fill hover:text-text focus-visible:outline-2 focus-visible:outline-tint"
      >
        <Icon name="close" size="sm" />
      </button>
    </section>
  );
}
