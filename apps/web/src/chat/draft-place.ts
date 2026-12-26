import type { AgentId, HostAgentSignIn, Machine } from "@aftermath/contracts";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { type CloudStage, useCloudProgress, useCloudWindow, useHostAgents } from "@/machines/cloud-setup";
import { blockedBy, wakeable } from "./machine-groups";
import { useMachines } from "./move-targets";

/*
 * Where new threads start: this Mac (null), or another machine picked in a new thread's composer.
 * One choice for every new thread, kept across restarts; the composer's chip always says it.
 */

/** Aftermath Cloud picked before there is a host: its id follows once it is known. */
const BUYING = "cloud";
const KEY = "aftermath.new-thread-place";

const stored = (): string | null => {
  try {
    const v = localStorage.getItem(KEY);
    return v === null || v === "" ? null : v;
  } catch {
    return null;
  }
};
let place = stored();
const listeners = new Set<() => void>();
export const setNewThreadPlace = (next: string | null): void => {
  if (next === place) return;
  place = next;
  try {
    if (next === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // This window remembers it.
  }
  for (const l of listeners) l();
};
export const pickCloud = (): void => setNewThreadPlace(BUYING);
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export interface DraftPlace {
  /** The machine new threads start on; null: this Mac, or a cloud host not known yet. */
  readonly hostId: string | null;
  readonly machine: Machine | null;
  /**
   * What sending does: starts here (`here`), there (`there`), there once it is up (`starting`);
   * opens the window to pay (`buy`) or to connect an agent (`connect`); nothing: it cannot (`away`).
   */
  readonly send: "here" | "there" | "starting" | "connect" | "buy" | "away";
}
const HERE: DraftPlace = { hostId: null, machine: null, send: "here" };

/** The pure part: what a picked place comes to. */
export const draftPlace = (of: {
  readonly place: string | null;
  readonly stage: CloudStage;
  /** The host a purchase is making, once known. */
  readonly made: string | null;
  readonly machines: ReadonlyArray<Machine> | null;
  readonly agents: ReadonlyArray<HostAgentSignIn> | null;
  readonly agent: AgentId;
}): DraftPlace => {
  const { place: at, stage, made, machines, agents, agent } = of;
  if (at === null) return HERE;
  const hostId = at === BUYING ? made : at;
  if (hostId === null) return { hostId: null, machine: null, send: stage === "start" ? "starting" : "buy" };
  const machine = machines?.find((m) => m.id === hostId) ?? null;
  if (machine === null) return { hostId, machine, send: made === hostId ? "starting" : machines === null ? "there" : "away" };
  const first = machine.kind === "cloud" && (machine.cloud?.state === "waking" || !machine.connected) && machine.cloud?.held == null && machine.cloud?.state !== "failed" && machine.cloud?.state !== "removing" && machine.cloud?.state !== "wake_failed";
  if (first) return { hostId, machine, send: "starting" };
  if (blockedBy(machine) !== null && !wakeable(machine)) return { hostId, machine, send: "away" };
  if (agents?.find((a) => a.agent === agent)?.signedIn === false) return { hostId, machine, send: "connect" };
  return { hostId, machine, send: "there" };
};

/** Where this new thread starts. `enabled`: a draft in this Mac's own window with a git project. */
export function useDraftPlace(enabled: boolean, agent: AgentId): DraftPlace {
  const at = useSyncExternalStore(subscribe, () => place);
  const away = enabled && at !== null;
  const { open, bought } = useCloudWindow();
  const progress = useCloudProgress();
  // Only while another machine is picked: the stream keeps every machine's link up.
  const machines = useMachines(away);
  const made = bought === null ? null : (bought.hostId ?? progress.pack?.hostId ?? progress.host?.id ?? null);
  const hostId = at === BUYING ? made : at;
  const machine = machines?.find((m) => m.id === hostId);
  const up = away && machine !== undefined && machine.connected && machine.state !== "asleep" && blockedBy(machine) === null ? machine.id : null;
  const [agents, refresh] = useHostAgents(up);
  // Something may have been signed in while the window was open.
  useEffect(() => {
    if (!open && up !== null) refresh();
  }, [open, up, refresh]);
  useEffect(() => {
    if (!enabled || at !== BUYING) return;
    // The purchase has its host now, or was left.
    if (made !== null) setNewThreadPlace(made);
    else if (bought === null && !open) setNewThreadPlace(null);
  }, [enabled, at, open, bought, made]);
  useEffect(() => {
    // The machine is gone (removed, signed out): new threads start here again.
    if (away && machines !== null && at !== BUYING && made !== at && !machines.some((m) => m.id === at) && machines.some((m) => m.kind === "this-mac")) setNewThreadPlace(null);
  }, [away, machines, at, made]);
  const { stage } = progress;
  return useMemo(() => (enabled ? draftPlace({ place: at, stage, made, machines, agents, agent }) : HERE), [enabled, at, stage, made, machines, agents, agent]);
}
