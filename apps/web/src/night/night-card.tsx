import { type AgentId, NIGHT_COPY } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { fill } from "@/chat/moves";
import { useMachines } from "@/chat/move-targets";
import { blockedBy } from "@/chat/machine-groups";
import { useMoves } from "@/chat/use-moves";
import { useAgents, useWorkspace } from "@/data/store";
import { cloudOffered, useCloudBilling } from "@/machines/cloud-billing";
import { openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { nightPhase, staysBecause, workingThreads } from "./night";
import { openNightChoice, openNightProgress, quietNightCard, useNight } from "./night-store";
import { useNightSteps } from "./night-steps";

/*
 * The sidebar's quiet offer while agents work (Cloud-night-1-card.dc.html): close the Mac, they
 * carry on in the cloud. Only once one has worked for a while, so a short answer never raises it.
 */

const COPY = NIGHT_COPY.card;
/** An agent that has worked this long is likely to go on. */
const WORKING_MS = 60_000;

/** Whether `on` has held for `ms`. */
function useHeld(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!on) return setHeld(false);
    const timer = setTimeout(() => setHeld(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return held;
}

export function NightCard() {
  const owner = useIsHostOwner();
  const { night, window: at, quietUntil } = useNight();
  const steps = useNightSteps(night, useMoves());
  const moving = night !== null && nightPhase(steps.map((s) => s.step)) === "moving";
  const projects = useWorkspace()?.projects;
  const agents = useAgents();
  const working = useMemo(
    () => workingThreads(projects ?? []).filter((t) => staysBecause(t, agents.find((a) => a.id === t.agent)?.label ?? t.agent) === null),
    [projects, agents],
  );
  const offers = owner && !isRemoteWindow() && Date.now() > quietUntil;
  const held = useHeld(offers && working.length > 0, WORKING_MS);
  if (!offers && !moving) return null;
  if (moving && at === "closed") {
    const n = steps.length;
    return (
      <Card agents={steps.map((s) => s.thread.agent)} title={n === 1 ? NIGHT_COPY.moving.titleOne : fill(NIGHT_COPY.moving.title, { n: String(n) })} note={NIGHT_COPY.moving.note}>
        <Button type="button" variant="secondary" size="sm" data-testid="night-show" className="w-full" onClick={openNightProgress}>
          {COPY.show}
        </Button>
      </Card>
    );
  }
  return held && !moving && working.length > 0 ? <Offer agents={working.map((t) => t.agent)} /> : null;
}

function Offer({ agents }: { readonly agents: ReadonlyArray<AgentId> }) {
  const machines = useMachines(true);
  const billing = useCloudBilling();
  const clouds = machines?.filter((m) => m.kind === "cloud") ?? [];
  const usable = clouds.some((m) => blockedBy(m) === null);
  // A host that can't take work now, or no way to get one: nothing to offer.
  if (machines === null || (clouds.length > 0 ? !usable : !cloudOffered(billing))) return null;
  const n = agents.length;
  return (
    <Card agents={agents} title={n === 1 ? COPY.one : fill(COPY.many, { n: String(n) })} note={n === 1 ? COPY.noteOne : COPY.note} onDismiss={quietNightCard}>
      <Button
        type="button"
        size="sm"
        data-testid="night-continue"
        className="w-full font-semibold"
        onClick={() => (clouds.length > 0 ? openNightChoice() : openCloudWindow({ ask: { project: null, text: "", start: openNightChoice } }))}
      >
        {COPY.action}
      </Button>
    </Card>
  );
}

function Card({ agents, title, note, onDismiss, children }: { readonly agents: ReadonlyArray<AgentId>; readonly title: string; readonly note: string; readonly onDismiss?: () => void; readonly children: React.ReactNode }) {
  return (
    <section data-testid="night-card" aria-label={title} className="no-drag mx-3 mb-1 flex flex-col rounded-card border border-sidebar-line bg-surface p-3.5 text-ui-base">
      <div className="mb-2.5 flex items-center">
        {[...new Set(agents)].slice(0, 4).map((a, i) => (
          <span key={a} aria-hidden="true" className={cnTile(i)}>
            <AgentLogoMark agent={a} size="sm" />
          </span>
        ))}
        <span className="flex-1" />
        {onDismiss === undefined ? null : (
          <button
            type="button"
            data-testid="night-dismiss"
            aria-label={COPY.dismiss}
            title={COPY.dismiss}
            onClick={onDismiss}
            className="-mr-1 inline-flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-s3-fill hover:text-text focus-visible:outline-2 focus-visible:outline-tint"
          >
            <Icon name="close" size="sm" />
          </button>
        )}
      </div>
      <span className="font-semibold text-text">{title}</span>
      <span className="mt-0.5 mb-3 text-ui-sm text-text-muted">{note}</span>
      {children}
    </section>
  );
}

/** Overlapping tiles, each cut out of the one before. */
const cnTile = (i: number): string => `inline-flex size-6 items-center justify-center rounded-md bg-surface-2 ring-2 ring-surface ${i === 0 ? "" : "-ml-1.25"}`;
