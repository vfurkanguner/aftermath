import { type CloudUsage, type Machine, type MachineCapabilities, MACHINES_COPY, type MachineState, type StageResult } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/*
 * The Machines view's words and tones (Cloud 2), kept pure so they are tested apart from React.
 * A colour is never the only signal: every tone comes with the state's words.
 */

export const stateTone = (state: MachineState): StatusTone => {
  switch (state) {
    case "working":
      return "running";
    case "waiting":
      return "warning";
    case "done":
      return "success";
    case "offline":
      return "danger";
    default:
      return "neutral";
  }
};

/** The route chip: the route in use, else "Not connected". */
export const routeText = (m: Machine): string => (m.route === null ? MACHINES_COPY.noRoute : MACHINES_COPY.routes[m.route]);

/** The second line under a machine's name: its kind, then why it needs the owner or when it was seen. */
export const machineSubtitle = (m: Machine, now: number = Date.now()): string => {
  const kind = MACHINES_COPY.kinds[m.kind];
  if (m.kind === "this-mac") return kind;
  // A cloud host's lifecycle first: whether it is up matters before whether this Mac connected.
  if (m.cloud?.state === "wake_failed" || m.cloud?.state === "failed")
    return `${kind} · ${m.cloud.state === "failed" ? MACHINES_COPY.cloud.states.failed : MACHINES_COPY.cloud.wakeFailed.replace("{detail}", m.cloud.detail ?? "no reason given")}`;
  if (m.cloud?.state === "waking" || m.cloud?.state === "removing") return `${kind} · ${MACHINES_COPY.cloud.states[m.cloud.state]}`;
  if (m.cloud?.state === "asleep") return `${kind} · ${MACHINES_COPY.stateHints.asleep}`;
  if (!m.connected) return `${kind} · ${MACHINES_COPY.notConnectedYet}`;
  if (m.problem !== null) return `${kind} · ${MACHINES_COPY.problems[m.problem]}`;
  if (m.state === "asleep") return `${kind} · ${MACHINES_COPY.stateHints.asleep}`;
  if (m.route !== null) return kind;
  return `${kind} · ${m.lastSeenAt === null ? MACHINES_COPY.never : MACHINES_COPY.lastSeen.replace("{date}", ago(m.lastSeenAt, now))}`;
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export const ago = (iso: string, now: number = Date.now()): string => {
  const ms = Math.max(0, now - Date.parse(iso));
  if (!Number.isFinite(ms) || ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
  const days = Math.floor(ms / DAY);
  return `${days} day${days === 1 ? "" : "s"} ago`;
};

/**
 * The state badge: a cloud host's own lifecycle when it is between states (waking, didn't wake,
 * not created, being removed), else the machine's honest state.
 */
export const stateBadge = (m: Machine): { readonly text: string; readonly tone: StatusTone } => {
  const c = m.cloud?.state;
  if (c === "waking" || c === "removing") return { text: MACHINES_COPY.cloud.states[c], tone: "running" };
  if (c === "wake_failed" || c === "failed") return { text: MACHINES_COPY.cloud.states[c], tone: "danger" };
  return { text: MACHINES_COPY.states[m.state], tone: stateTone(m.state) };
};

const dateOf = (unixS: number): string =>
  new Date(unixS * 1000).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** A cloud host's spend-limit notices: new runs wait until the period resets. */
export const limitNotices = (m: Machine): string[] =>
  (m.cloud?.limitsReached ?? []).map((l) =>
    (l.accountId === null ? MACHINES_COPY.cloud.limitAll : MACHINES_COPY.cloud.limitMember)
      .replace("{period}", MACHINES_COPY.cloud.periods[l.period])
      .replace("{spent}", l.spentUsd.toFixed(2))
      .replace("{limit}", l.limitUsd.toFixed(2))
      .replace("{resets}", dateOf(l.resetsAt)),
  );

/**
 * What a machine row offers: open its window, connect to it, pair with it (a Mac), wake a sleeping
 * cloud host (or retry a failed wake), or nothing. A cloud host that is not awake is never opened or
 * connected to: only waking it (a person's click) starts it.
 */
export const primaryAction = (m: Machine): "open" | "connect" | "pair" | "wake" | "retry" | null => {
  if (m.kind === "this-mac") return null;
  const c = m.cloud?.state;
  if (c === "asleep") return "wake";
  if (c === "wake_failed") return "retry";
  if (c === "waking" || c === "failed" || c === "removing") return null;
  if (m.connected) return "open";
  return m.kind === "mac" ? "pair" : "connect";
};

/** Why a cloud host was not created or removed, in words (the control plane's own when it gave some). */
export const cloudFailureText = (error: unknown, action: "create" | "remove" = "create"): string => {
  const e = error as { reason?: keyof typeof MACHINES_COPY.cloudCreate.failures; message?: string } | undefined;
  const refusedOrFailed = e?.reason === undefined || e.reason === "refused" || e.reason === "provider";
  const words =
    action === "remove" && refusedOrFailed
      ? MACHINES_COPY.removeCloudFailed
      : e?.reason === undefined
        ? MACHINES_COPY.cloudCreate.failures.provider
        : MACHINES_COPY.cloudCreate.failures[e.reason];
  return words.replace("{message}", e?.message?.trim() || "the account server did not say why");
};

/** Cloud hosts can be removed from their row (the control plane checks who may). */
export const canRemoveCloud = (m: Machine): boolean => m.kind === "cloud" && m.cloud != null && m.cloud.state !== "removing";

export const stageTone = (s: StageResult): StatusTone => (s.status === "ok" ? "success" : s.status === "failed" ? "danger" : "neutral");

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(n < 10 ? 2 : 1));
const usd = (n: number): string => `$${n.toFixed(2)}`;

/** The usage view's four totals, in words. */
export const usageTotals = (u: CloudUsage): { readonly label: string; readonly value: string }[] => {
  const c = MACHINES_COPY.usage;
  return [
    { label: c.running, value: c.hours.replace("{n}", fmt(u.total.hours)) },
    { label: c.asleep, value: c.hours.replace("{n}", fmt(u.total.asleepHours)) },
    { label: c.storage, value: c.gbHours.replace("{n}", fmt(u.total.storageGbHours)) },
    { label: c.spend, value: usd(u.total.usd) },
  ];
};

/** A whole-account limit's state, in words ("$2.50 of $10.00", "Reached"). */
export const limitText = (l: CloudUsage["limits"][number]): string =>
  `${MACHINES_COPY.usage.spentOf.replace("{spent}", l.spentUsd.toFixed(2)).replace("{limit}", l.limitUsd.toFixed(2))}${l.reached ? ` · ${MACHINES_COPY.usage.reached}` : ""}`;

/** A typed limit: a positive amount, empty for none (`null`), or `undefined` when it is not a number. */
export const parseLimit = (text: string): number | null | undefined => {
  const t = text.trim().replace(/^\$/, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 1_000_000 ? Math.round(n * 100) / 100 : undefined;
};

/**
 * AFT-627: what a machine can run, in one line: "macOS 26.1 · arm64 · 10 cores · 32 GB · 2 of 3
 * test slots free · Xcode 26.1 · 4 simulators · Docker 27.3 · display · Node 24.1.0 · pnpm, npm ·
 * postgres". Only what it has is named (no "no Docker").
 */
export const capabilitiesLine = (c: MachineCapabilities): string => {
  const parts: string[] = [c.osVersion ?? c.os, c.arch, `${c.cores} cores`, `${Math.round(c.memTotal / 1024 ** 3)} GB`];
  if (c.testSlots !== null) parts.push(`${c.testSlots.free} of ${c.testSlots.total} test slots free`);
  if (c.xcode !== null) parts.push(`Xcode ${c.xcode}`);
  if (c.simulators !== null) parts.push(`${c.simulators} simulator${c.simulators === 1 ? "" : "s"}`);
  if (c.docker !== null) parts.push(`Docker ${c.docker}`);
  if (c.display) parts.push("display");
  if (c.node !== null) parts.push(`Node ${c.node}`);
  if (c.packageManagers.length > 0) parts.push(c.packageManagers.map((m) => m.name).join(", "));
  if (c.services.length > 0) parts.push(c.services.join(", "));
  return parts.join(" · ");
};
