import { type Machine, MACHINES_COPY, type MachineState, type StageResult } from "@aftermath/contracts";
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

/** What a machine row offers: open its window, connect to it, pair with it (a Mac), or nothing. */
export const primaryAction = (m: Machine): "open" | "connect" | "pair" | null => {
  if (m.kind === "this-mac") return null;
  if (m.connected) return "open";
  return m.kind === "mac" ? "pair" : "connect";
};

export const stageTone = (s: StageResult): StatusTone => (s.status === "ok" ? "success" : s.status === "failed" ? "danger" : "neutral");
