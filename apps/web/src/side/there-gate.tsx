import { type Machine, MOVE_COPY } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { fill } from "@/chat/moves";
import { type ThreadPlace, useThreadPlace } from "@/chat/thread-place";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { cloudFailureText, primaryAction, stateBadge } from "@/machines/machine-words";
import { openSettingsTab } from "@/settings/settings-store";

/*
 * A tool of a thread that works on another machine (its files, a terminal there): shown while that
 * machine is reached. Opening the tab never wakes a cloud host by itself: that uses its hours.
 */

const COPY = MOVE_COPY.panel;

export function ThereGate({ threadId, children }: { readonly threadId: string | null; readonly children: ReactNode }) {
  const place = useThreadPlace(threadId);
  // Once shown, a short break of the link leaves it in place: what was open there goes on.
  const shown = useRef(false);
  if (place === null) return children;
  if (place.state === "up" || (place.state === "reaching" && shown.current)) {
    shown.current = true;
    return children;
  }
  shown.current = false;
  return place.state === "unknown" ? null : <NotUp place={place} />;
}

function NotUp({ place }: { readonly place: ThreadPlace }) {
  const { name, state, machine } = place;
  if (state === "reaching" || state === "waking")
    return (
      <EmptyState
        className="h-full"
        data-testid="there-gate"
        data-state={state}
        role="status"
        title={
          <span className="inline-flex items-center gap-2">
            <Spinner aria-hidden role="presentation" />
            {fill(state === "waking" ? COPY.waking : COPY.reaching, { name })}
          </span>
        }
        description={state === "waking" ? COPY.wakingNote : undefined}
      />
    );
  return <Asleep name={name} machine={machine!} />;
}

function Asleep({ name, machine }: { readonly name: string; readonly machine: Machine }) {
  const [asked, setAsked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { state } = machine.cloud ?? {};
  useEffect(() => setAsked(false), [state]);
  const action = primaryAction(machine);
  const wake = (): void => {
    setAsked(true);
    setProblem(null);
    void call((c) => c.WakeMachine({ machineId: machine.id })).then((r) => {
      if (r.ok) return;
      setAsked(false);
      setProblem(cloudFailureText(r.error));
    });
  };
  const wakes = action === "wake" || action === "retry";
  return (
    <EmptyState
      className="h-full"
      data-testid="there-gate"
      data-state="asleep"
      icon="asleep"
      title={action === "wake" ? fill(COPY.asleep, { name }) : `${name}: ${stateBadge(machine).text}`}
      description={problem ?? (wakes ? COPY.asleepNote : undefined)}
      action={
        wakes ? (
          <Button size="sm" data-testid="there-gate-wake" disabled={asked} onClick={wake}>
            {asked ? <Spinner aria-hidden role="presentation" /> : null}
            {COPY.wake}
          </Button>
        ) : (
          <Button size="sm" variant="secondary" onClick={() => openSettingsTab("machines")}>
            {COPY.machines}
          </Button>
        )
      }
    />
  );
}
