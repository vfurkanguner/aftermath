import { MAC_BUSY_COPY, SIGN_IN_AGENTS, type SlowingWork, type Thread } from "@aftermath/contracts";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cloudOffered, useCloudBilling } from "@/machines/cloud-billing";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { fill } from "./moves";

/*
 * "This Mac is busy" (Mac-busy.dc.html): the composer's machine turns amber while agents slow this
 * Mac down, and its menu offers Aftermath Cloud or fewer cards at once. The server says whose work
 * slows it (`ResourceSnapshot.slowing`); this asks only while an agent works, and shows it only once
 * it has held for a while and there is something to do about it.
 */

const READ_MS = 30_000;
/** Slow readings (two minutes of them) before it is said: a short build never raises it. */
export const HOLD_READS = 5;
/** Good readings in a row before it is taken back, so it doesn't come and go. */
const CLEAR_READS = 2;
/** "Not now" holds for this long, as the night card's does. */
const QUIET_MS = 7 * 24 * 60 * 60_000;
/** After "Run fewer at once": what runs finishes first, so the Mac stays busy for a while. */
const FEWER_QUIET_MS = 60 * 60_000;
const QUIET_KEY = "aftermath.mac-busy.quiet";

// ---------------------------------------------------------------- plain data

export interface BusyState {
  /** Slow readings so far; 0: it isn't slow. Readings, not time: one that failed or a Mac that slept adds none. */
  readonly slow: number;
  /** Good readings since the last slow one. */
  readonly clear: number;
  readonly work: ReadonlyArray<SlowingWork>;
  /** The board's agent runs. */
  readonly runs: number;
}
export const CALM: BusyState = { slow: 0, clear: 0, work: [], runs: 0 };

export const nextBusy = (s: BusyState, work: ReadonlyArray<SlowingWork>, runs: number): BusyState => {
  if (work.length > 0) return { slow: s.slow + 1, clear: 0, work, runs };
  if (s.slow === 0 || s.clear + 1 >= CLEAR_READS) return CALM;
  return { ...s, clear: s.clear + 1 };
};

export interface MacBusy {
  /** The agents that slow this Mac: chats at work, and cards. */
  readonly agents: number;
  /** The chats of them that could go to the cloud (their use of the simulator is not known here). */
  readonly goes: ReadonlyArray<Thread>;
  readonly cards: number;
  /** The board's agent runs now, slowing it or not, reviews included: what "Run fewer at once" goes by. */
  readonly boardRuns: number;
}

/** What there is to say and do; null: nothing. */
export const macBusy = (work: ReadonlyArray<SlowingWork>, threads: ReadonlyArray<Thread>, boardRuns: number, cloud: boolean): MacBusy | null => {
  const running = threads.filter((t) => t.status === "running" && t.move === undefined);
  const cards = work.filter((w) => w.cardId !== null).length;
  const slow = new Set(work.flatMap((w) => (w.cardId === null && w.threadId !== null ? [w.threadId] : [])));
  const chats = running.filter((t) => slow.has(t.id) && t.card === undefined);
  const goes = cloud ? chats.filter((t) => (SIGN_IN_AGENTS as ReadonlyArray<string>).includes(t.agent) && !t.hidden && t.parentThreadId === null && t.repos === undefined) : [];
  if (goes.length === 0 && !(cards > 0 && boardRuns > 1)) return null;
  return { agents: chats.length + cards, goes, cards, boardRuns };
};

export const canRunFewer = (b: MacBusy): boolean => b.cards > 0 && b.boardRuns > 1;

/** The board's new limit: one fewer than run now, never more than it was. */
export const fewerCards = (boardRuns: number, limit: number): number => Math.max(1, Math.min(limit, boardRuns) - 1);

/**
 * The line under the title. `goes`: how many can move; `simulator`: how many can't because they use
 * it; `away`: the cloud host can't take any now; `from`: "From $20 a month", for someone with no cloud yet.
 */
export const busyLine = (of: { readonly agents: number; readonly goes: number; readonly simulator: number; readonly cards: number; readonly away: boolean; readonly from: string | null }): string => {
  const one = of.agents === 1;
  if (of.goes > 0) {
    const what = of.goes < of.agents ? (of.goes === 1 ? MAC_BUSY_COPY.goesOneOf : fill(MAC_BUSY_COPY.goesSome, { k: String(of.goes) })) : one ? MAC_BUSY_COPY.goesOne : MAC_BUSY_COPY.goesAll;
    return of.from === null ? what : `${what}, ${of.from.charAt(0).toLowerCase()}${of.from.slice(1)}`;
  }
  if (of.cards === of.agents) return one ? MAC_BUSY_COPY.boardOne : MAC_BUSY_COPY.board;
  if (of.simulator === of.agents) return one ? MAC_BUSY_COPY.simulatorOne : MAC_BUSY_COPY.simulator;
  if (of.away) return one ? MAC_BUSY_COPY.awayOne : MAC_BUSY_COPY.away;
  return one ? MAC_BUSY_COPY.staysOne : MAC_BUSY_COPY.stays;
};

// ---------------------------------------------------------------- the readings, shared by every composer

const readQuiet = (): number => {
  try {
    return Number(localStorage.getItem(QUIET_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
};

interface Shown {
  readonly work: ReadonlyArray<SlowingWork>;
  readonly runs: number;
}
const NONE: Shown = { work: [], runs: 0 };
let state = CALM;
let shown = NONE;
let quietUntil = readQuiet();
let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

const show = (): void => {
  const on = state.slow >= HOLD_READS && Date.now() >= quietUntil;
  const next = on ? { work: state.work, runs: state.runs } : NONE;
  if (JSON.stringify(next) === JSON.stringify(shown)) return;
  shown = next;
  for (const l of listeners) l();
};
const read = (): void => {
  if (Date.now() < quietUntil) return;
  void call((c) => c.SampleResources({})).then((r) => {
    if (users === 0) return;
    // A reading that failed says nothing either way.
    if (r.ok && r.value.sampled) state = nextBusy(state, r.value.slowing ?? [], r.value.boardRuns ?? 0);
    show();
  });
};
const use = (): (() => void) => {
  users += 1;
  if (users === 1) {
    read();
    timer = setInterval(read, READ_MS);
  }
  return () => {
    users -= 1;
    if (users > 0) return;
    if (timer !== null) clearInterval(timer);
    timer = null;
    state = CALM;
    show();
  };
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Says nothing for a while: a week after "Not now", an hour once fewer cards were asked for. */
export const quietMacBusy = (why: "dismissed" | "fewer"): void => {
  quietUntil = Date.now() + (why === "dismissed" ? QUIET_MS : FEWER_QUIET_MS);
  state = CALM;
  try {
    localStorage.setItem(QUIET_KEY, String(quietUntil));
  } catch {
    // Quiet in this window only then.
  }
  show();
};

/** What slows this Mac down, for its owner in its own window; null: nothing to say. */
export function useMacBusy(): MacBusy | null {
  const owner = useIsHostOwner();
  const here = owner && !isRemoteWindow();
  const projects = useWorkspace()?.projects;
  const threads = useMemo(() => (projects ?? []).flatMap((p) => p.threads), [projects]);
  const working = here && threads.some((t) => t.status === "running" && t.move === undefined);
  useEffect(() => (working ? use() : undefined), [working]);
  const { work, runs } = useSyncExternalStore(subscribe, () => shown, () => shown);
  const slow = here && work.length > 0;
  const cloud = cloudOffered(useCloudBilling(undefined, false, slow));
  return useMemo(() => (slow ? macBusy(work, threads, runs, cloud) : null), [slow, work, runs, threads, cloud]);
}
