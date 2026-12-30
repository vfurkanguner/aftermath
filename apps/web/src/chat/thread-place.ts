import { type Machine, MOVE_COPY } from "@aftermath/contracts";
import { useMemo } from "react";
import { useThreadMeta } from "@/data/store";
import { isRemoteWindow } from "@/remote/remote-config";
import { useMachines } from "./move-targets";
import { movesOf } from "./moves";
import { useMoves } from "./use-moves";

/** The other machine a thread works on, and whether it can be asked for anything now. */
export interface ThreadPlace {
  readonly hostId: string;
  /** A cloud host is Aftermath Cloud. */
  readonly name: string;
  readonly cloud: boolean;
  /** `unknown`: not read yet. `asleep`: not awake, and only a person's click changes that. */
  readonly state: "unknown" | "up" | "reaching" | "waking" | "asleep";
  readonly machine: Machine | null;
}

export const placeState = (machines: ReadonlyArray<Machine> | null, machine: Machine | null): ThreadPlace["state"] => {
  if (machines === null) return "unknown";
  if (machine === null) return "reaching";
  const cloud = machine.cloud?.state;
  if (cloud === "waking") return "waking";
  if (cloud !== undefined && cloud !== "running") return "asleep";
  return machine.route === null ? "reaching" : "up";
};

/** The cloud host a thread works on, by its name, while it sleeps or wakes: what is sent there waits. */
export function useWaking(threadId: string): string | null {
  const name = useThreadMeta(threadId)?.move?.peer?.name;
  const place = useThreadPlace(threadId);
  return place !== null && place.cloud && (place.state === "asleep" || place.state === "waking") ? (name ?? place.name) : null;
}

/** Where a thread that went to another machine works; null: here (or its copy here is only kept). */
export function useThreadPlace(threadId: string | null): ThreadPlace | null {
  const move = useThreadMeta(threadId ?? "")?.move;
  const gone = !isRemoteWindow() && move?.state === "moved";
  const moves = useMoves(gone);
  const followed = gone && threadId !== null && movesOf(moves, threadId).mine?.away !== undefined;
  const hostId = followed ? (move.peer?.hostId ?? null) : null;
  const machines = useMachines(hostId !== null);
  const peerName = move?.peer?.name ?? "";
  return useMemo(() => {
    if (hostId === null) return null;
    const machine = machines?.find((m) => m.id === hostId) ?? null;
    const cloud = machine === null || machine.kind === "cloud";
    return { hostId, name: cloud ? MOVE_COPY.picker.cloud : (machine?.name ?? peerName), cloud, state: placeState(machines, machine), machine };
  }, [hostId, machines, peerName]);
}
