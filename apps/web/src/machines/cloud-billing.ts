import type { CloudBilling, CloudPackage } from "@aftermath/contracts";
import { useEffect, useSyncExternalStore } from "react";
import { call } from "@/data/connection";

/*
 * The cloud packages, the account's own and each team's, read once for everything that shows them:
 * the package section, a machine's card, the purchase window. Read again when the window is looked
 * at, and every few seconds while a payment is being made.
 */

const PAYING_MS = 4_000;

/** `undefined`: not read yet; `null`: not available (signed out, or nothing is sold here). */
type Answer = CloudBilling | null | undefined;
interface Entry {
  value: Answer;
  users: number;
  /** Shown places that wait for a payment. */
  waiting: number;
  timer: ReturnType<typeof setInterval> | null;
  reading: boolean;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const entryOf = (teamId: string | undefined): Entry => {
  const key = teamId ?? "";
  let e = entries.get(key);
  if (e === undefined) entries.set(key, (e = { value: undefined, users: 0, waiting: 0, timer: null, reading: false }));
  return e;
};

/** A payment is out: finished in the browser, or answered soon. */
const beingPaid = (b: Answer): boolean => b != null && b.packages.some((p) => p.paying !== null);

const pace = (teamId: string | undefined, e: Entry): void => {
  const on = e.users > 0 && (e.waiting > 0 || beingPaid(e.value));
  if (on && e.timer === null) e.timer = setInterval(() => reloadCloudBilling(teamId), PAYING_MS);
  else if (!on && e.timer !== null) {
    clearInterval(e.timer);
    e.timer = null;
  }
};

export const reloadCloudBilling = (teamId?: string): void => {
  const e = entryOf(teamId);
  if (e.reading) return;
  e.reading = true;
  void call((c) => c.GetCloudBilling({ teamId })).then((r) => {
    e.reading = false;
    // A failed read changes nothing that is shown; the first one says there is none.
    if (r.ok) e.value = r.value;
    else if (e.value === undefined) e.value = null;
    pace(teamId, e);
    for (const l of listeners) l();
  });
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** `wait`: something shown waits for a payment, so it is read often. `on` false: nothing is asked. */
export function useCloudBilling(teamId?: string, wait = false, on = true): Answer {
  const value = useSyncExternalStore(subscribe, () => entryOf(teamId).value);
  useEffect(() => {
    if (!on) return;
    const e = entryOf(teamId);
    e.users += 1;
    const read = () => reloadCloudBilling(teamId);
    read();
    window.addEventListener("focus", read);
    return () => {
      e.users -= 1;
      pace(teamId, e);
      window.removeEventListener("focus", read);
    };
  }, [teamId, on]);
  useEffect(() => {
    if (!wait) return;
    const e = entryOf(teamId);
    e.waiting += 1;
    pace(teamId, e);
    return () => {
      e.waiting -= 1;
      pace(teamId, e);
    };
  }, [teamId, wait]);
  return value;
}

/** Whether a cloud host can be had here: signed in, to an account server that sells or makes them. */
export const cloudOffered = (b: Answer): boolean => b != null && (b.on || b.setUp !== false);

/** The package a host runs on; null: none. */
export const packageOf = (b: Answer, hostId: string): CloudPackage | null => b?.packages.find((p) => p.hostId === hostId) ?? null;
