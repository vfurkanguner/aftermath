import { type CloudBilling, type CloudPackage, type CloudSize, type HostAgentSignIn, MACHINES_COPY, type Machine, type SignInAgent } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { useMachines } from "@/chat/move-targets";
import { call } from "@/data/connection";
import { isRemoteWindow } from "@/remote/remote-config";
import { useCloudBilling } from "./cloud-billing";

/*
 * Getting Aftermath Cloud, from any place that offers it (the composer, Machines, setup): one
 * window that goes on after the payment, until an agent is connected. What was bought is followed
 * with the window closed too, and after a restart, so the host is connected as soon as it is up and
 * the composer can say how far it is.
 */

/** What was bought and is not ready yet. `purchase` null: a host made where nothing is sold. */
export interface CloudBought {
  readonly purchase: string | null;
  readonly size: CloudSize;
  /** The payment page; null where nothing is sold. */
  readonly url: string | null;
  readonly teamId?: string | undefined;
  /** The host, once known (at once where nothing is sold, or when its package ended before). */
  readonly hostId: string | null;
  readonly at: number;
}

/** The message waiting for a cloud host: what the window's last button sends. */
export interface CloudAsk {
  readonly project: string | null;
  readonly text: string;
  /** `signedIn`: the agents connected there. */
  readonly start: (hostId: string, signedIn: ReadonlyArray<SignInAgent>) => void;
  /** The agent the message is for; absent: any one that is connected will do. */
  readonly agent?: SignInAgent;
  /** The agent it was written to, where another one may answer it too. */
  readonly wants?: SignInAgent;
}

interface CloudWindowState {
  readonly open: boolean;
  readonly bought: CloudBought | null;
  readonly ask: CloudAsk | null;
  /** A host whose package ended: the package bought is for it. */
  readonly forHost: { readonly id: string; readonly teamId?: string | undefined } | null;
}

const KEY = "aftermath.cloud-bought";
/** Something bought and not finished is followed this long after. */
const FOLLOW_MS = 24 * 60 * 60_000;

const stored = (): CloudBought | null => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as CloudBought | null;
    return v !== null && typeof v.at === "number" && Date.now() - v.at < FOLLOW_MS && (v.size === "standard" || v.size === "large") ? v : null;
  } catch {
    return null;
  }
};

let state: CloudWindowState = { open: false, bought: stored(), ask: null, forHost: null };
const listeners = new Set<() => void>();
const set = (next: Partial<CloudWindowState>): void => {
  state = { ...state, ...next };
  if ("bought" in next) {
    try {
      if (state.bought === null) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, JSON.stringify(state.bought));
    } catch {
      // Only this window follows it then.
    }
  }
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useCloudWindow = (): CloudWindowState => useSyncExternalStore(subscribe, () => state);

/** Opens the window: where a purchase was left, else on the packages. */
export const openCloudWindow = (from: { readonly ask?: CloudAsk; readonly forHost?: { readonly id: string; readonly teamId?: string | undefined } } = {}): void =>
  // For a host whose package ended it starts over, unless that is what is being paid.
  set({ open: true, ask: from.ask ?? null, forHost: from.forHost ?? null, ...(from.forHost === undefined || state.bought?.hostId === from.forHost.id ? {} : { bought: null }) });
/** Opens the window to connect agents on a host that is up. */
export const connectAgentsOn = (hostId: string, ask?: CloudAsk): void =>
  set({ open: true, ask: ask ?? null, forHost: null, bought: { purchase: null, size: "standard", url: null, hostId, at: Date.now() } });
/** Closed on a host that did not start: it goes on in Machines, and the window starts over. */
export const closeCloudWindow = (): void => set({ open: false, ask: null, forHost: null, ...(current.stage === "failed" ? { bought: null } : {}) });
export const setCloudBought = (bought: CloudBought | null): void => set({ bought });

export type CloudStage = "pick" | "pay" | "start" | "failed" | "agents" | "ready";

/** Which step a purchase is at, from what the account server, this Mac and the host say. */
export const cloudStage = (of: {
  readonly bought: CloudBought | null;
  readonly pack: CloudPackage | null;
  readonly host: Machine | null;
  readonly agents: readonly HostAgentSignIn[] | null;
}): CloudStage => {
  const { bought, pack, host, agents } = of;
  if (bought === null) return "pick";
  if (bought.purchase !== null && pack?.active !== true) return "pay";
  if (host?.cloud?.state === "failed" || host?.cloud?.state === "wake_failed") return "failed";
  if (host === null || !host.connected || (host.cloud != null && host.cloud.state !== "running")) return "start";
  if (agents === null) return "start";
  return agents.some((a) => a.signedIn === true) ? "ready" : "agents";
};

/** A host just made is connected to as soon as it is up; it is tried again this often until it answers. */
const CONNECT_MS = 5_000;
/** A host just made shows up well within this; one that never does was removed. */
const GONE_MS = 2 * 60_000;
const AGENTS_MS = 5_000;

export interface CloudSetup {
  readonly stage: CloudStage;
  readonly billing: CloudBilling | null | undefined;
  readonly pack: CloudPackage | null;
  readonly host: Machine | null;
  readonly agents: readonly HostAgentSignIn[] | null;
  readonly refreshAgents: () => void;
}

/** Each agent's sign-in on a host that is up; asked again until every one answered. */
export function useHostAgents(hostId: string | null): readonly [readonly HostAgentSignIn[] | null, () => void] {
  const [rows, setRows] = useState<{ readonly hostId: string; readonly rows: readonly HostAgentSignIn[] } | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (hostId === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () =>
      void call((c) => c.GetHostAgentSignIns({ hostId })).then((r) => {
        if (!alive) return;
        const known = r.ok && r.value.some((a) => a.signedIn !== null);
        if (known) setRows({ hostId, rows: r.value });
        else timer = setTimeout(read, AGENTS_MS);
      });
    read();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [hostId, asked]);
  return [rows !== null && rows.hostId === hostId ? rows.rows : null, useCallback(() => setAsked((n) => n + 1), [])];
}

const usable = (m: Machine): boolean => m.connected && (m.cloud == null || m.cloud.state === "running");

let current: CloudSetup = { stage: "pick", billing: undefined, pack: null, host: null, agents: null, refreshAgents: () => undefined };
/** How far the purchase is, for places outside the window (the composer, setup). */
export const useCloudProgress = (): CloudSetup => useSyncExternalStore(subscribe, () => current);

/** Follows what was bought: mounted once, by the window's host. */
export function useCloudFollow(): CloudSetup {
  const { open, bought, forHost } = useCloudWindow();
  const following = bought !== null && !isRemoteWindow();
  const machines = useMachines(following);
  const waiting = following && bought.purchase !== null;
  const billing = useCloudBilling(bought?.teamId ?? forHost?.teamId, waiting, waiting || open);
  const pack = waiting ? (billing?.packages.find((p) => p.purchase === bought.purchase) ?? null) : null;
  const hostId = bought?.hostId ?? pack?.hostId ?? null;
  const host = hostId === null ? null : (machines?.find((m) => m.id === hostId) ?? null);
  // Removed meanwhile (here or on another device): there is nothing left to follow.
  const missing = following && machines !== null && (host === null ? !waiting || pack?.active === true : host.cloud?.state === "removing");
  const met = useRef<string | null>(null);
  if (host !== null) met.current = bought?.purchase ?? bought?.hostId ?? null;
  const seen = bought !== null && met.current === (bought.purchase ?? bought.hostId);
  useEffect(() => {
    if (!missing) return;
    const timer = setTimeout(() => setCloudBought(null), seen ? 0 : GONE_MS);
    return () => clearTimeout(timer);
  }, [missing, seen]);
  // Admitted by its account once it is up; it may not answer in its first moments.
  const admit = host !== null && !host.connected && host.cloud?.state === "running" ? host.id : null;
  useEffect(() => {
    if (admit === null) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = () =>
      void call((c) => c.ConnectMachine({ machineId: admit })).then((r) => {
        if (alive && !r.ok) timer = setTimeout(connect, CONNECT_MS);
      });
    connect();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [admit]);
  // It slept before its agents were connected: opening the window is a person asking for it.
  const wake = open && host?.cloud?.state === "asleep" && host.cloud.held == null ? host.id : null;
  useEffect(() => {
    if (wake !== null) void call((c) => c.WakeMachine({ machineId: wake }));
  }, [wake]);
  const [agents, refreshAgents] = useHostAgents(host !== null && usable(host) ? host.id : null);
  const stage = cloudStage({ bought, pack, host, agents });
  // Told once when it is up while nobody looks; what is ready is followed no longer.
  const told = useRef(false);
  useEffect(() => {
    if (stage === "pick" || stage === "pay") told.current = false;
    if (open) {
      if (stage === "agents") told.current = true;
      return;
    }
    if (stage === "ready") setCloudBought(null);
    else if (stage === "agents" && !told.current) {
      told.current = true;
      pushNoticeToast(MACHINES_COPY.cloudBuy.start.ready, "done");
    }
  }, [stage, open]);
  const setup: CloudSetup = { stage, billing, pack, host, agents, refreshAgents };
  useEffect(() => {
    current = setup;
    for (const l of listeners) l();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- its parts; the object is new each time
  }, [stage, billing, pack, host, agents]);
  return setup;
}
