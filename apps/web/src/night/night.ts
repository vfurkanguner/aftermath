import { type AgentId, MOVE_COPY, NIGHT_COPY, type MoveRefusal, SIGN_IN_AGENTS, type Thread, type ThreadMoveView } from "@aftermath/contracts";
import { fill, isLiveMove } from "@/chat/moves";
import type { PartView } from "@/data/thread-view";

/*
 * Threads sent to work in the cloud while this Mac is closed, as plain data: which can go, how far
 * each is, and what the morning after has to say. The night itself (which threads, when) is kept
 * by `night-store.ts`; everything else is read from the moves this Mac has.
 */

/** A thread of the night, as it was here when it left. */
export interface NightThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly agent: AgentId;
}

export interface Night {
  readonly at: number;
  readonly hostId: string;
  /** Finished work comes back by itself. */
  readonly home: boolean;
  /** The package's hours when it began; null: none are counted. */
  readonly hoursLeft: number | null;
  readonly threads: ReadonlyArray<NightThread>;
  /** This Mac was closed since. */
  readonly closed: boolean;
  /** Threads looked at since. */
  readonly seen: ReadonlyArray<string>;
  /** Moves refused before they began, by thread. */
  readonly refused?: Readonly<Record<string, string>>;
  /** When a thread that stayed was sent again (its earlier move no longer counts), by thread. */
  readonly again?: Readonly<Record<string, number>>;
}

/** What a night is expected to take; hosts are paid by the hour, however many agents work. */
export const NIGHT_HOURS = 8;

const { choose, moving, stayed, morning, back } = NIGHT_COPY;

/** Threads whose agent works here right now: the person's own, not another thread's helper. */
export const workingThreads = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): ReadonlyArray<Thread> =>
  projects.flatMap(({ threads }) => threads).filter((t) => t.status === "running" && t.move === undefined && t.parentThreadId === null && !t.hidden);

/** Why a thread can't go, in words; null: it can. */
export const staysBecause = (thread: Pick<Thread, "agent" | "card" | "repos">, agentLabel: string): string | null =>
  thread.card !== undefined ? choose.card : thread.repos !== undefined ? choose.repos : (SIGN_IN_AGENTS as ReadonlyArray<string>).includes(thread.agent) ? null : fill(choose.agent, { agent: agentLabel });

/** The turn drives the simulator (or a device) that is on this Mac. */
export const usesSimulator = (parts: ReadonlyArray<PartView>): boolean => parts.some((p) => p.kind === "tool" && p.name.startsWith("mcp__aftermath-device__"));

export const hoursLine = (left: number): string =>
  left < NIGHT_HOURS ? fill(choose.hoursShort, { left: String(Math.floor(left)) }) : fill(choose.hours, { n: String(NIGHT_HOURS), left: String(Math.floor(left)) });

export const percentOf = (m: Pick<ThreadMoveView, "bytesDone" | "bytesTotal">): number => (m.bytesTotal === 0 ? 0 : Math.min(100, Math.floor((100 * m.bytesDone) / m.bytesTotal)));

export type NightStep =
  | { readonly kind: "wait"; readonly text: string }
  | { readonly kind: "copy"; readonly percent: number }
  | { readonly kind: "connect" }
  | { readonly kind: "there" }
  | { readonly kind: "stayed"; readonly text: string };

/** This night's move of a thread: the newest one out. */
export const moveOut = (since: number, threadId: string, moves: ReadonlyArray<ThreadMoveView>): ThreadMoveView | undefined =>
  moves.find((m) => m.direction === "out" && m.threadId === threadId && (m.at ?? 0) >= since);

const whyStayed = (error: string | null): string =>
  error === null ? stayed.cancelled : error === "offline" || error === "failed" || !(error in MOVE_COPY.errors) ? stayed.offline : MOVE_COPY.errors[error as MoveRefusal];

/** A move has begun, or was refused, within this; else the app was closed before it was asked for. */
const BEGIN_MS = 2 * 60_000;

/** How far one thread is. `refusal`: its move was refused before it began; `forMs`: how long ago it was sent. */
export const stepOf = (move: ThreadMoveView | undefined, refusal: string | undefined, forMs = 0): NightStep => {
  if (refusal !== undefined) return refusal === "agent-signed-out" ? { kind: "connect" } : { kind: "stayed", text: whyStayed(refusal) };
  if (move === undefined && forMs > BEGIN_MS) return { kind: "stayed", text: stayed.offline };
  if (move === undefined) return { kind: "wait", text: moving.preparing };
  if (move.state === "done") return { kind: "there" };
  if (move.state === "failed" || move.state === "cancelled") return move.error === "agent-signed-out" ? { kind: "connect" } : { kind: "stayed", text: whyStayed(move.error) };
  if (move.waits === "agent") return { kind: "connect" };
  if (move.waits === "host") return { kind: "wait", text: moving.host };
  if (move.state === "finishing") return { kind: "wait", text: moving.finishing };
  if (move.state === "preparing") return { kind: "wait", text: moving.preparing };
  return { kind: "copy", percent: percentOf(move) };
};

/** What the window says: they move, all went, or some stayed. */
export const nightPhase = (steps: ReadonlyArray<NightStep>): "moving" | "done" | "stayed" =>
  steps.some((s) => s.kind === "wait" || s.kind === "copy") ? "moving" : steps.every((s) => s.kind === "there") ? "done" : "stayed";

export const copyingLine = (branch: boolean, files: number | null): string =>
  !branch ? moving.copying : files === null || files === 0 ? moving.copyingBranch : files === 1 ? moving.copyingFile : fill(moving.copyingFiles, { n: String(files) });

export const backLine = (branch: boolean, files: number | null): string =>
  !branch ? back.thread : files === null || files === 0 ? back.branch : files === 1 ? back.file : fill(back.files, { n: String(files) });

export interface MorningRow {
  readonly thread: NightThread;
  readonly state: "asking" | "ready" | "stopped" | "working" | "returning" | "back";
  readonly line: string;
  readonly percent: number | null;
  /** What opens: the thread that came back, else its copy here. */
  readonly openId: string;
}

/** The threads of the night that still have something to say, what needs the person first. Null: nothing. */
export const morningOf = (night: Night | null, moves: ReadonlyArray<ThreadMoveView>): { readonly rows: ReadonlyArray<MorningRow>; readonly returning: boolean } | null => {
  if (night === null || !night.closed) return null;
  const all = night.threads.flatMap((thread): ReadonlyArray<MorningRow> => {
    if (night.seen.includes(thread.threadId)) return [];
    const out = moveOut(night.at, thread.threadId, moves);
    if (out?.state !== "done") return [];
    const inn = out.peerThreadId === undefined ? undefined : moves.find((m) => m.direction === "in" && m.sourceThreadId === out.peerThreadId);
    const said = out.away?.line ?? null;
    const row = { thread, openId: thread.threadId, percent: null };
    if (inn !== undefined && isLiveMove(inn)) return [{ ...row, state: "returning", line: moving.copyingBranch, percent: percentOf(inn) }];
    const stopped = out.away?.state === "failed";
    if (inn?.state === "done" && inn.threadId !== null) return [{ ...row, state: stopped ? "stopped" : "back", line: said ?? morning.done, openId: inn.threadId }];
    if (out.away === undefined || out.away.state === "working") return [{ ...row, state: "working", line: morning.working }];
    if (out.away.state === "asking") return [{ ...row, state: "asking", line: said ?? morning.waits }];
    return [{ ...row, state: stopped ? "stopped" : "ready", line: said ?? (stopped ? MOVE_COPY.there.failed : morning.done) }];
  });
  if (all.length === 0) return null;
  const returning = all.some((r) => r.state === "returning");
  const order: ReadonlyArray<MorningRow["state"]> = returning ? ["back", "ready", "stopped", "returning", "working", "asking"] : ["asking", "stopped", "back", "ready", "working", "returning"];
  return { rows: [...all].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)), returning };
};

/** "7 hours used, 105 left"; null when it can't be told (no package, or hours were added since). */
export const usedLine = (before: number | null, left: number | null): string | null => {
  if (before === null || left === null || left > before) return null;
  const used = Math.round(before - left);
  const words = used === 0 ? morning.usedLess : used === 1 ? morning.usedOne : morning.used;
  return fill(words, { used: String(used), left: String(Math.floor(left)) });
};
