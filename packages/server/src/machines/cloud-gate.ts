import type { CloudHostRow } from "../auth/account-client.js";

/*
 * Cloud 3: what the control plane says about the account's cloud hosts, shared by the Machines list
 * and every dial (the link manager's). The rule (spec "UX decisions" 2): no background connection
 * wakes a sleeping host, and a sleeping host is not dialed at all. Only a person waking it
 * (`WakeMachine` → the control plane) starts it. Reading the control plane never touches a host.
 *
 * A host the control plane does not list (a Mac, an own server, or the control plane unreachable)
 * is not held back: the gate only says no for a cloud host it knows is not running.
 */

/** The control plane is read at most this often (it is the Worker, never the host). */
export const CLOUD_EVERY_MS = 15 * 1000;
/** While a host starts, so it is dialed as soon as it is up; not for one that never comes up. */
export const CLOUD_WAKING_EVERY_MS = 2 * 1000;
const WAKING_MAX_MS = 10 * 60 * 1000;

export interface CloudGate {
  /** The control plane's view, read again when older than `CLOUD_EVERY_MS` (or `force`). */
  readonly hosts: (force?: boolean) => Promise<ReadonlyMap<string, CloudHostRow>>;
  /** The last view, without reading (empty before the first read). */
  readonly known: () => ReadonlyMap<string, CloudHostRow>;
  /** False for a cloud host the control plane reports not running: do not dial it. */
  readonly mayDial: (hostId: string) => Promise<boolean>;
  /** That host is starting, as last read: worth asking `mayDial` again soon. */
  readonly waking: (hostId: string) => boolean;
  /** A fresh state for one host (after a wake). */
  readonly update: (row: CloudHostRow) => void;
}

export const makeCloudGate = (opts: { readonly read: () => Promise<readonly CloudHostRow[] | undefined>; readonly now?: () => number }): CloudGate => {
  const now = opts.now ?? Date.now;
  let view = new Map<string, CloudHostRow>();
  let at: number | undefined;
  let reading: Promise<ReadonlyMap<string, CloudHostRow>> | undefined;
  /** Grows with each `update`: a read begun before one is older than it. */
  let updates = 0;
  /** Since when each starting host has been seen to. */
  const since = new Map<string, number>();
  const see = (next: Map<string, CloudHostRow>) => {
    view = next;
    for (const id of since.keys()) if (next.get(id)?.state !== "waking") since.delete(id);
    for (const [id, row] of next) if (row.state === "waking" && !since.has(id)) since.set(id, now());
  };
  const waking = (hostId: string) => now() - (since.get(hostId) ?? Number.NEGATIVE_INFINITY) < WAKING_MAX_MS;
  const every = () => ([...since.keys()].some(waking) ? CLOUD_WAKING_EVERY_MS : CLOUD_EVERY_MS);

  const hosts = (force = false): Promise<ReadonlyMap<string, CloudHostRow>> => {
    if (!force && at !== undefined && now() - at < every()) return Promise.resolve(view);
    const before = updates;
    reading ??= opts
      .read()
      .catch(() => undefined)
      .then((rows) => {
        // Unreadable: keep the last view (a sleeping host stays asleep until we hear otherwise).
        if (updates !== before) return view;
        if (rows !== undefined) see(new Map(rows.map((r) => [r.hostId, r])));
        at = now();
        return view;
      })
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };

  return {
    hosts,
    known: () => view,
    waking,
    mayDial: async (hostId) => {
      const row = (await hosts()).get(hostId);
      return row === undefined || row.state === "running";
    },
    update: (row) => {
      updates += 1;
      see(new Map(view).set(row.hostId, row));
    },
  };
};
