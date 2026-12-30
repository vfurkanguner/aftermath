import "./cloud-card.css";
import type { AgentId, Machine } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import type { TurnView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { packageOf, useCloudBilling } from "@/machines/cloud-billing";
import { AddHoursDialog } from "@/machines/cloud-package";
import { cloudFailureText } from "@/machines/machine-words";
import { openSettingsTab } from "@/settings/settings-store";
import { type CloudLook, lookOf } from "./cloud-look";
import { CloudScene } from "./cloud-scene";
import { useLeaving } from "./leaving";
import { useThreadPlace } from "./thread-place";

/*
 * The owner's cloud machine in a chat: a small window of the product in the state's colour, the state
 * in words, and the one thing to do about it. It stands where the thread waits for that machine: as the
 * thread starts there, goes there or comes back, and under its last turn while the machine is not up.
 */

const NAME = "Your cloud machine";
/** Nothing came of a wake for this long: the card stops saying that it wakes. */
const REACH_MS = 90_000;

const LOOKS: Readonly<Record<CloudLook, { readonly words: string; readonly icon: IconName; readonly tone: string; readonly spin?: true }>> = {
  setup: { words: "Setting up", icon: "spinner", tone: "text-hue-pink", spin: true },
  waking: { words: "Waking up", icon: "spinner", tone: "text-hue-orange", spin: true },
  ready: { words: "Ready", icon: "cloud", tone: "text-hue-teal" },
  asleep: { words: "Asleep", icon: "asleep", tone: "text-hue-violet" },
  "wake-failed": { words: "Did not wake up", icon: "close", tone: "text-hue-red" },
  failed: { words: "Could not be set up", icon: "close", tone: "text-hue-red" },
  hours: { words: "No hours left", icon: "clock", tone: "text-text-muted" },
  package: { words: "Its package ended", icon: "asleep", tone: "text-hue-violet" },
  moving: { words: "Moving this thread there", icon: "arrowUp", tone: "text-hue-blue" },
  back: { words: "Bringing this thread back", icon: "arrowDown", tone: "text-hue-blue" },
};

export interface CloudCardProps {
  readonly look: CloudLook;
  /** The thread it is about, for the drawing. */
  readonly thread: { readonly agent: AgentId; readonly title: string };
  /** In place of the state's own words. */
  readonly words?: string | undefined;
  /** What went wrong with what was pressed. */
  readonly problem?: string | null;
  readonly percent?: number | undefined;
  readonly hoursLeft?: number;
  readonly children?: ReactNode;
}

export function CloudCard({ look, thread, words, problem = null, percent, hoursLeft = 0, children }: CloudCardProps) {
  const is = LOOKS[look];
  return (
    <div className="cc-card w-full max-w-124">
      <div data-testid="cloud-card" data-look={look} role="status" className="not-prose flex min-h-29 w-full items-center overflow-hidden rounded-2xl bg-s3-fill pr-5">
        <CloudScene look={look} agent={thread.agent} title={thread.title} hoursLeft={hoursLeft} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3 py-3 pl-5">
          <div className="flex min-w-32 flex-1 flex-col gap-0.5">
            <span className="text-ui-md font-medium text-text">{NAME}</span>
            <span className="flex items-start gap-1.75 text-ui-base text-text-muted">
              <Icon name={is.icon} size="sm" aria-hidden className={cn("mt-0.75 shrink-0", is.tone, is.spin === true && "motion-safe:animate-spin")} />
              <span className="min-w-0">
                {problem ?? words ?? is.words}
                {percent === undefined ? null : <span data-testid="thread-move-percent" className="tabular-nums">{` ${percent}%`}</span>}
              </span>
            </span>
          </div>
          {children === undefined || children === null ? null : <span className="flex shrink-0 items-center gap-2">{children}</span>}
        </div>
      </div>
    </div>
  );
}

/** The card of a machine that is not up, with what gets it up; `children`: what else can be done there. */
export function CloudMachineCard({ look, machine, thread, children }: { readonly look: CloudLook; readonly machine: Machine | null; readonly thread: CloudCardProps["thread"]; readonly children?: ReactNode }) {
  const [asked, setAsked] = useState(false);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const state = machine?.cloud?.state;
  const held = machine?.cloud?.held;
  useEffect(() => {
    setAsked(false);
    setProblem(null);
  }, [state, held]);
  useEffect(() => {
    if (!asked) return;
    const timer = setTimeout(() => setAsked(false), REACH_MS);
    return () => clearTimeout(timer);
  }, [asked]);
  const teamId = machine?.cloud?.teamId ?? undefined;
  const billing = useCloudBilling(teamId, false, look === "hours");
  const pack = machine === null ? null : packageOf(billing, machine.id);
  const offer = pack === null ? undefined : billing?.offers[pack.size];
  // A payment under way or a refused card is settled in Settings, Machines.
  const canAdd = billing?.canPay === true && pack !== null && pack.paying === null && !pack.cardRefused && !pack.pastDue && offer !== undefined && pack.adds.length > 0;
  const wake = (): void => {
    if (machine === null) return;
    setAsked(true);
    setProblem(null);
    void call((c) => c.WakeMachine({ machineId: machine.id })).then((r) => {
      if (r.ok) return;
      setAsked(false);
      setProblem(cloudFailureText(r.error));
    });
  };
  const action = (label: string, testId: string, run: () => void) => (
    <Button type="button" variant="chip" size="sm" data-testid={testId} onClick={run}>
      {label}
    </Button>
  );
  const machines = () => action("Open Machines", "cloud-card-machines", () => openSettingsTab("machines"));
  const shown = asked ? "waking" : look;
  return (
    <>
      <CloudCard look={shown} thread={thread} problem={problem} hoursLeft={Math.floor(pack?.hoursLeft ?? 0)}>
        {children}
        {shown === "asleep"
          ? action("Wake up", "cloud-card-wake", wake)
          : shown === "wake-failed"
            ? action("Try again", "cloud-card-wake", wake)
            : shown === "hours" && canAdd
              ? action("Add hours", "cloud-card-hours", () => setAdding(true))
              : shown === "hours" || shown === "package" || shown === "failed"
                ? machines()
                : null}
      </CloudCard>
      {/* Open, it stays: a declined card is said in it. */}
      {(canAdd || adding) && pack !== null && offer !== undefined ? <AddHoursDialog open={adding} pack={pack} offer={offer} teamId={teamId} onClose={() => setAdding(false)} /> : null}
    </>
  );
}

/** How long it says that the machine is up, once it woke. */
const READY_MS = 4_000;

/** Under a thread that works on the owner's cloud machine: that machine, while it is not up. */
export function ThreadCloudCard({ threadId, turns }: { readonly threadId: string; readonly turns: ReadonlyArray<TurnView> }) {
  const meta = useThreadMeta(threadId);
  const place = useThreadPlace(threadId);
  const sending = useLeaving(threadId).length > 0;
  const [woke, setWoke] = useState(false);
  const state = place?.state;
  useEffect(() => {
    if (state === "waking") setWoke(true);
    else if (state === "asleep") setWoke(false);
    else if ((state === "up" || state === "reaching") && woke) {
      const timer = setTimeout(() => setWoke(false), state === "up" ? READY_MS : REACH_MS);
      return () => clearTimeout(timer);
    }
  }, [state, woke]);
  // Before its first turn is here, the thread's start says it (`ThreadStart`).
  if (meta === undefined || place === null || !place.cloud || turns.length === 0) return null;
  const answering = sending || turns.at(-1)?.state === "running";
  // Up, but not reached yet: it is still on its way.
  const look = state === "up" ? (woke && !answering ? "ready" : null) : state === "reaching" ? (woke ? "waking" : null) : lookOf(place.machine);
  if (look === null) return null;
  return (
    <div className="pt-5">
      <CloudMachineCard look={look} machine={place.machine} thread={meta} />
    </div>
  );
}
