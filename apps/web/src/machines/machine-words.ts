import { type CloudBilling, type CloudOffer, type CloudPackage, type HostHealth, type Machine, type MachineCapabilities, MACHINES_COPY, type MachineState, type StageResult } from "@aftermath/contracts";
import type { IconName } from "@/components/ui/icon";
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

/**
 * A cloud host its control plane says is running, with no link to it now. This Mac lets go of one it
 * does not use (a held link would keep it awake, and its hours running), so this is its usual state.
 */
const runsUnwatched = (m: Machine): boolean => m.cloud?.state === "running" && m.state === "unknown" && m.problem === null;

/** The second line under a machine's name: its kind, then why it needs the owner or when it was seen. */
export const machineSubtitle = (m: Machine, now: number = Date.now()): string => {
  const kind = MACHINES_COPY.kinds[m.kind];
  if (m.kind === "this-mac") return kind;
  // A cloud host's lifecycle first: whether it is up matters before whether this Mac connected.
  if (m.cloud?.state === "wake_failed" || m.cloud?.state === "failed" || m.cloud?.state === "removing") return kind;
  if (m.cloud?.state === "waking") return `${kind} · ${MACHINES_COPY.cloud.ready}`;
  if (m.cloud?.state === "asleep") return `${kind} · ${m.cloud.held == null ? MACHINES_COPY.cloud.opens : MACHINES_COPY.cloud.states.asleep}`;
  if (!m.connected) return `${kind} · ${MACHINES_COPY.notConnectedYet}`;
  if (m.problem !== null) return `${kind} · ${MACHINES_COPY.problems[m.problem]}`;
  if (m.state === "asleep") return `${kind} · ${MACHINES_COPY.stateHints.asleep}`;
  if (m.route !== null || m.connecting === true || runsUnwatched(m)) return kind;
  // Not reached now: when it was, which says more than what kind it is.
  return m.lastSeenAt === null ? `${kind} · ${MACHINES_COPY.never}` : MACHINES_COPY.lastSeen.replace("{date}", ago(m.lastSeenAt, now));
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 minutes ago", "3 hours ago", "yesterday", "2 days ago". */
export const ago = (iso: string, now: number = Date.now()): string => {
  const ms = Math.max(0, now - Date.parse(iso));
  if (!Number.isFinite(ms) || ms < MINUTE) return "just now";
  const of = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (ms < HOUR) return of(Math.floor(ms / MINUTE), "minute");
  if (ms < DAY) return of(Math.floor(ms / HOUR), "hour");
  return ms < 2 * DAY ? "yesterday" : of(Math.floor(ms / DAY), "day");
};

export interface StateBadge {
  readonly text: string;
  readonly tone: StatusTone;
  readonly icon: IconName;
  /** How the icon moves while something is under way. */
  readonly motion?: "spin" | "rise";
}

const STATE_ICON: Readonly<Record<MachineState, IconName>> = { working: "running", waiting: "ask", done: "success", asleep: "asleep", offline: "failed", unknown: "info" };

/**
 * The state badge: a cloud host's own lifecycle when it is between states (starting, waking, didn't
 * wake, not created, being removed) or held (no hours left, no package, runs paused), else the
 * machine's honest state. The icon says it before the words do.
 */
export const TONE_TEXT: Readonly<Record<StateBadge["tone"], string>> = {
  running: "text-text-muted",
  success: "text-status-success",
  warning: "text-status-warning",
  danger: "text-status-danger",
  neutral: "text-text-muted",
  info: "text-status-info",
  waiting: "text-status-waiting",
};

export const CONNECTING: StateBadge = { text: MACHINES_COPY.connecting, tone: "info", icon: "spinner", motion: "spin" };

export const stateBadge = (m: Machine): StateBadge => {
  const c = m.cloud;
  const words = MACHINES_COPY.cloud.states;
  switch (c?.state) {
    case "waking":
      // Never reached yet: this is its first start.
      return m.lastSeenAt === null ? { text: words.starting, tone: "info", icon: "spinner", motion: "spin" } : { text: words.waking, tone: "info", icon: "wake", motion: "rise" };
    case "wake_failed":
      return { text: words.wake_failed, tone: "danger", icon: "error" };
    case "failed":
      return { text: words.failed, tone: "danger", icon: "failed" };
    case "removing":
      return { text: words.removing, tone: "neutral", icon: "delete" };
  }
  if (c?.held === "hours") return { text: words.hours, tone: "warning", icon: "hoursOut" };
  if (c?.held === "package") return { text: words.package, tone: "warning", icon: "hoursOut" };
  if (c?.limitsReached.some((l) => l.accountId === null)) return { text: words.paused, tone: "warning", icon: "runsPaused" };
  if (m.connecting === true) return CONNECTING;
  if (runsUnwatched(m)) return { text: words.running, tone: "success", icon: "success" };
  return { text: MACHINES_COPY.states[m.state], tone: stateTone(m.state), icon: STATE_ICON[m.state], ...(m.state === "working" ? { motion: "spin" as const } : {}) };
};

/** "January 14"; from epoch seconds. */
export const dayOf = (unixS: number): string => new Date(unixS * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric" });

/** The whole-account model spend limit some cloud host reached; null: none. */
export const reachedLimit = (machines: readonly Machine[]): { readonly title: string; readonly note: string } | null => {
  const l = machines.flatMap((m) => (m.cloud?.teamId == null ? (m.cloud?.limitsReached ?? []) : [])).find((x) => x.accountId === null);
  if (l === undefined) return null;
  return {
    title: MACHINES_COPY.spend.reached.replace("{spent}", money(l.spentUsd * 100)).replace("{limit}", money(l.limitUsd * 100)),
    note: MACHINES_COPY.spend.reachedNote.replace("{date}", dayOf(l.resetsAt)),
  };
};

/** A cloud host's member limits: that member's new runs wait. */
export const limitNotices = (m: Machine): string[] =>
  (m.cloud?.limitsReached ?? []).filter((l) => l.accountId !== null).map((l) => MACHINES_COPY.cloud.limitMember.replace("{date}", dayOf(l.resetsAt)));

/**
 * What a machine row offers: open its window, connect to it, pair with it (a Mac), wake a sleeping
 * cloud host (or retry a failed wake), or nothing. A cloud host that is not awake is never opened or
 * connected to: only waking it (a person's click) starts it.
 */
export const primaryAction = (m: Machine): "open" | "connect" | "pair" | "wake" | "retry" | null => {
  if (m.kind === "this-mac") return null;
  const c = m.cloud?.state;
  // Nothing wakes one without hours or a package: its notice says what does.
  if (c === "asleep") return m.cloud?.held == null ? "wake" : null;
  if (c === "wake_failed") return "retry";
  if (c === "waking" || c === "failed" || c === "removing") return null;
  if (m.connected) return "open";
  return m.kind === "mac" ? "pair" : "connect";
};

/** Why something about a cloud host did not work, in words (the control plane's own when it gave some). */
export const cloudFailureText = (error: unknown): string => {
  const e = error as { reason?: keyof typeof MACHINES_COPY.cloudFailures; message?: string } | undefined;
  return MACHINES_COPY.cloudFailures[e?.reason ?? "provider"].replace("{message}", e?.message?.trim() || "the account server did not say why");
};

/** A machine used from here before that does not answer now: its card checks why by itself. Never a cloud host: a check would keep it awake. */
export const checksItself = (m: Machine): boolean => (m.kind === "mac" || m.kind === "server") && m.connected && m.route === null && m.lastSeenAt !== null;

/** A step of the check as a sentence ("This Mac is online", "Studio doesn't answer"); a cloud host's failed step in the check's own words (it may only be asleep). */
export const stageTitle = (s: StageResult, m: Pick<Machine, "name" | "kind">): string =>
  s.status !== "ok" && m.kind === "cloud" ? s.text : MACHINES_COPY.diagnosis[s.status === "ok" ? "ok" : "bad"][s.stage].replace("{name}", m.name);

/** Any other machine can be taken off the account and this Mac, connected or not; one the control plane runs is removed there (`canRemoveCloud`). */
export const canRemove = (m: Machine): boolean => m.kind !== "this-mac" && m.cloud == null;

/** Cloud hosts can be removed from their row (the control plane checks who may). */
export const canRemoveCloud = (m: Machine): boolean => m.kind === "cloud" && m.cloud != null && m.cloud.state !== "removing";

/** A cloud host that is up can be put to sleep, so its hours stop. */
export const canSleepCloud = (m: Machine): boolean => m.kind === "cloud" && m.cloud?.state === "running";

/** A typed limit: a positive amount, empty for none (`null`), or `undefined` when it is not a number. */
export const parseLimit = (text: string): number | null | undefined => {
  const t = text.trim().replace(/^\$/, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 1_000_000 ? Math.round(n * 100) / 100 : undefined;
};

/** US cents as money: "$20", "$0.17", "-$1.20". */
export const money = (cents: number): string => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** A package's line under its title: "Standard package, $20 a month. Renews January 14." */
export const packageLine = (b: CloudBilling, p: CloudPackage): string => {
  const c = MACHINES_COPY.package;
  const day = dayOf(p.renewsAt);
  const offer = b.offers[p.size];
  const when = !p.active ? c.ended : p.cancels ? c.ends : p.nextSize !== null ? c.becomes.replace("{size}", c.sizes[p.nextSize]) : c.renews;
  return c.line
    .replace("{size}", c.sizes[p.size])
    .replace("{price}", money(offer?.monthCents ?? 0))
    .replace("{who}", b.teamName == null ? "" : c.paidBy.replace("{team}", b.teamName))
    .replace("{when}", when.replace("{date}", day));
};

/** The adding of hours in a sentence: "50 hours for $5. Never more than $55 a month in all." */
export const autoAddLine = (template: string, o: CloudOffer): string =>
  template.replace("{hours}", String(o.addHours)).replace("{price}", money(o.addCents)).replace("{max}", money(o.maxCents));

/** "112 hours left"; a started hour counts as one. */
export const hoursLeftText = (n: number): string => (Math.ceil(n) === 1 ? MACHINES_COPY.package.leftOne : MACHINES_COPY.package.left.replace("{n}", String(Math.max(0, Math.ceil(n)))));

/** How many hours a day a month's package is, and how many more days added hours are at that pace. */
export const hoursADay = (o: CloudOffer): number => Math.max(1, Math.round(o.hours / 30));
export const daysFor = (hours: number, o: CloudOffer): number => Math.round(hours / hoursADay(o));

/** The short line on a card: "10 cores · 24 GB · macOS 26.5 · Xcode 26.5". */
export const specsLine = (c: MachineCapabilities): string =>
  [`${c.cores} cores`, `${Math.round(c.memTotal / 1024 ** 3)} GB`, c.osVersion ?? c.os, ...(c.xcode === null ? [] : [`Xcode ${c.xcode}`])].join(" · ");

/** One of this Mac's meters: how much of something is in use (0 to 1), in words. */
export interface Meter {
  readonly label: string;
  readonly value: string;
  readonly share: number;
  readonly high: boolean;
  readonly note: string;
}

const MEMORY_HIGH = 0.9;

/** Memory, processor and (with a board) test slots, as the card shows them. */
export const metersOf = (h: HostHealth, slots: { readonly total: number; readonly free: number } | null): readonly Meter[] => {
  const used = h.memTotal <= 0 ? 0 : Math.min(1, Math.max(0, (h.memTotal - h.memFree) / h.memTotal));
  const perCore = h.cores <= 0 ? 0 : h.load1 / h.cores;
  const taken = slots === null ? 0 : slots.total - slots.free;
  return [
    { label: "Memory", value: `${Math.round(used * 100)}%`, share: used, high: used >= MEMORY_HIGH, note: used >= MEMORY_HIGH ? "Almost full" : `${(h.memFree / 1024 ** 3).toFixed(1)} GB free` },
    { label: "Processor", value: perCore >= 1 ? "Busy" : perCore >= 0.5 ? "Working" : "Quiet", share: Math.min(1, perCore), high: false, note: `Load ${h.load1.toFixed(1)} on ${h.cores} cores` },
    ...(slots === null || slots.total === 0
      ? []
      : [{ label: "Test slots", value: `${taken} of ${slots.total}`, share: taken / slots.total, high: false, note: taken === 0 ? "All free" : slots.free === 0 ? "All in use" : `${slots.free} free` }]),
  ];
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
