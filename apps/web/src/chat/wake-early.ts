import type { Machine } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { wakeable } from "./machine-groups";

/*
 * A sleeping cloud host takes a minute or more to start: it is woken while the message to it is still
 * being written, not only once it is sent. Never for a draft that was only opened, or a few stray keys:
 * a host that is up uses the package's hours.
 */

const ENOUGH = 10;
const AGAIN_MS = 5 * 60_000;

/** The host to wake for it, when that machine is a cloud host asleep whose package has hours left. */
export const sleeperOf = (m: Machine | null | undefined): string | null => (m != null && wakeable(m) && m.cloud?.state === "asleep" && m.cloud.held == null ? m.id : null);

const asked = new Map<string, number>();
/**
 * Called with the text before and after each edit the person makes; asks once enough was added, and says
 * nothing when it is refused (sending says why). Text that was there already (a draft kept) never counts.
 */
export const earlyWaker = (now: () => number = Date.now) => {
  let host: string | null = null;
  let added = 0;
  return (hostId: string | null, before: string, after: string): void => {
    if (hostId !== host) [host, added] = [hostId, 0];
    const more = after.trim().length - before.trim().length;
    if (more <= 0) return;
    added += more;
    if (added < ENOUGH) return;
    added = 0;
    if (hostId === null || now() - (asked.get(hostId) ?? Number.NEGATIVE_INFINITY) < AGAIN_MS) return;
    asked.set(hostId, now());
    void call((c) => c.WakeMachine({ machineId: hostId }));
  };
};
