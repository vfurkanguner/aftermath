import { type Machine, MOVE_COPY, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { MACHINE_ICON, useMachines } from "@/chat/move-targets";
import { useMoves } from "@/chat/use-moves";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";

/*
 * Where a thread runs, as one quiet icon at the end of its sidebar row (Cloud-night-thread.dc.html).
 * Only when there is a choice of places: with this Mac alone every icon would say the same. A host's
 * own window has none either, everything in it runs on that host.
 */

export interface ThreadPlace {
  readonly icon: IconName;
  readonly label: string;
  /** Runs here: the quieter icon. */
  readonly here: boolean;
}

/** Whether threads can run anywhere but this Mac: a machine it is connected to, or a cloud host. */
export const hasOtherMachine = (machines: ReadonlyArray<Machine>): boolean =>
  machines.some((m) => m.kind !== "this-mac" && (m.connected || m.kind === "cloud"));

/** Null: no icon (one machine only). */
export const threadPlace = (thread: Pick<Thread, "move">, machines: ReadonlyArray<Machine> | null): ThreadPlace | null => {
  if (machines === null || !hasOtherMachine(machines)) return null;
  const peer = thread.move?.state === "moved" ? thread.move.peer : null;
  if (peer === null) return { icon: MACHINE_ICON["this-mac"], label: MOVE_COPY.picker.thisMac, here: true };
  const kind = machines.find((m) => m.id === peer.hostId)?.kind ?? "server";
  return { icon: MACHINE_ICON[kind], label: kind === "cloud" ? MOVE_COPY.picker.cloud : peer.name, here: false };
};

const Moves = createContext<ReadonlyArray<ThreadMoveView>>([]);

/** What a thread does on the machine it was sent to; undefined: it is here, or that isn't known. */
export function useAwayState(thread: Pick<Thread, "id" | "move">): NonNullable<ThreadMoveView["away"]>["state"] | undefined {
  const moves = useContext(Moves);
  return thread.move?.state === "moved" ? moves.find((m) => m.direction === "out" && m.threadId === thread.id && m.state === "done")?.away?.state : undefined;
}

const Machines = createContext<ReadonlyArray<Machine> | null>(null);

/** One list for every row under it. */
export function ThreadPlaces({ children }: { readonly children: ReactNode }) {
  const live = useMachines(!isRemoteWindow());
  // A reconnect starts the list again: the icons stay until the new one arrives.
  const [last, setLast] = useState<ReadonlyArray<Machine> | null>(null);
  useEffect(() => {
    if (live !== null) setLast(live);
  }, [live]);
  return (
    <Moves value={useMoves()}>
      <Machines value={live ?? last}>{children}</Machines>
    </Moves>
  );
}

export function ThreadPlaceIcon({ thread }: { readonly thread: Thread }) {
  const place = threadPlace(thread, useContext(Machines));
  return place === null ? null : (
    <span
      data-testid="thread-place"
      data-place={place.icon}
      role="img"
      title={place.label}
      aria-label={`Runs on ${place.label}`}
      className={cn("inline-flex shrink-0 text-text-muted", place.here ? "opacity-50" : "opacity-95")}
    >
      <Icon name={place.icon} size="sm" aria-hidden="true" />
    </span>
  );
}
