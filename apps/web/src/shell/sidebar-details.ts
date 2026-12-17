import type { Thread } from "@aftermath/contracts";
import type { RunLampState } from "@/components/run-lamp";

/*
 * UI 10: the sidebar's details at a glance (pure logic; `sidebar.tsx` renders it): a chat's short
 * relative time and hover line, a project's running / needs-you counts, and the sidebar-wide
 * "Needs you" summary.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/**
 * A chat row's time on its right: `now`, `5m`, `2h`, `3d`, `4w`, then the date (`Mar 4`, with
 * the year when it is not this one). Short, so a narrow sidebar keeps the title. An unreadable
 * date shows nothing.
 */
export const shortAgo = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const ms = Math.max(0, now - at);
  if (ms < MINUTE) return "now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  if (ms < WEEK) return `${Math.floor(ms / DAY)}d`;
  if (ms < 5 * WEEK) return `${Math.floor(ms / WEEK)}w`;
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", year: "numeric" });
};

/** The same time in words, for the hover line and screen readers: `just now`, `5 min ago`. */
export const longAgo = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const ms = Math.max(0, now - at);
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  if (ms < 5 * WEEK) return `${Math.floor(ms / DAY)} d ago`;
  return `on ${new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
};

/** The agent's name as people say it (`Thread.agent` is an id). */
const AGENT_NAME: Readonly<Record<Thread["agent"], string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" };
export const agentName = (agent: Thread["agent"]): string => AGENT_NAME[agent] ?? agent;

/** A chat's status in words, as its row's icon says it. */
const STATUS_WORDS: Readonly<Record<Thread["status"], string>> = {
  idle: "",
  running: "Running",
  "awaiting-approval": "Waiting for you",
};

/**
 * A chat row's hover line: its full title, then what runs it and when it last moved:
 * "Fix the login · Running · Claude (opus) · on Work · 5 min ago". The account only when given
 * (a single-account install has nothing to tell apart).
 */
export const chatHoverText = (thread: Thread, now: number, account?: string | null): string =>
  [
    thread.card?.title ?? thread.title,
    STATUS_WORDS[thread.status],
    thread.model === "" ? agentName(thread.agent) : `${agentName(thread.agent)} (${thread.model})`,
    account === undefined || account === null || account === "" ? "" : `on ${account}`,
    longAgo(thread.updatedAt, now),
  ]
    .filter((part) => part !== "")
    .join(" · ");

/** What runs and what waits for the owner among some chats. */
export interface Activity {
  readonly running: number;
  readonly needsYou: number;
}

/** Counted over the chats the sidebar shows (hidden ones are not in the list). */
export const activityOf = (threads: ReadonlyArray<Thread>): Activity => {
  let running = 0;
  let needsYou = 0;
  for (const t of threads) {
    if (t.hidden) continue;
    if (t.status === "running") running++;
    else if (t.status === "awaiting-approval") needsYou++;
  }
  return { running, needsYou };
};

/** A collapsed project's lamp: what needs the owner beats what runs; `idle` draws nothing. */
export const activityLamp = (a: Activity): RunLampState =>
  a.needsYou > 0 ? "needs-you" : a.running > 0 ? "running" : "idle";

/** "2 running, 1 waiting for you"; empty when nothing moves. */
export const activityText = (a: Activity): string =>
  [a.running > 0 ? `${a.running} running` : "", a.needsYou > 0 ? `${a.needsYou} waiting for you` : ""]
    .filter((s) => s !== "")
    .join(", ");

/**
 * The chats that wait for the owner, every project's, in the sidebar's order (projects, then
 * their chats): the "Needs you" summary opens the one after `currentId`, wrapping around, so
 * pressing it again walks through them all.
 */
export const needsYouChats = (projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>): Thread[] =>
  projects.flatMap(({ threads }) => threads.filter((t) => !t.hidden && t.status === "awaiting-approval"));

export const nextNeedsYou = (chats: ReadonlyArray<Thread>, currentId: string | null | undefined): Thread | undefined => {
  if (chats.length === 0) return undefined;
  const at = chats.findIndex((t) => t.id === currentId);
  return chats[(at + 1) % chats.length];
};
