import type { ResourceGroup, ResourceOwnerKind, ResourceProcess, ResourceSnapshot, ResourceTotals } from "@aftermath/contracts";

/*
 * The status bar's Resources, as words and rows (pure: no React). The server's snapshot holds one
 * group per owner (the app, an agent run, a terminal, a test run, an orphan); the popover shows
 * them by workspace → group → process, sorted by one column.
 */

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;
const GB_DECIMALS_BELOW = 10;

/** "0 MB", "9 MB", "846 MB", "1.2 GB", "24 GB". */
export const formatBytes = (bytes: number): string => {
  if (bytes < GIB) return `${Math.round(bytes / MIB)} MB`;
  const gb = bytes / GIB;
  return `${gb < GB_DECIMALS_BELOW ? gb.toFixed(1).replace(/\.0$/, "") : Math.round(gb)} GB`;
};

/** "0%", "<1%", "12%" (of one core: may pass 100). */
export const formatCpu = (cpu: number): string => {
  if (cpu <= 0) return "0%";
  if (cpu < 1) return "<1%";
  return `${Math.round(cpu)}%`;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long something has run: "45s", "12m", "3h 5m", "2d 4h". */
export const formatUptime = (ms: number): string => {
  const t = Math.max(0, ms);
  if (t < MINUTE) return `${Math.floor(t / SECOND)}s`;
  if (t < HOUR) return `${Math.floor(t / MINUTE)}m`;
  if (t < DAY) return `${Math.floor(t / HOUR)}h ${Math.floor((t % HOUR) / MINUTE)}m`;
  return `${Math.floor(t / DAY)}d ${Math.floor((t % DAY) / HOUR)}h`;
};

/** Everything Aftermath holds: the app, its agents, terminals, tests and leftovers. */
export const footprint = (totals: ResourceTotals): number =>
  totals.app + totals.agents + totals.terminals + totals.tests + totals.orphans;

/** The legend's parts, in the bar's order; Orphans only when there are some. */
export interface LegendPart {
  readonly key: keyof ResourceTotals;
  readonly label: string;
  readonly bytes: number;
}

const LEGEND: ReadonlyArray<{ readonly key: keyof ResourceTotals; readonly label: string }> = [
  { key: "app", label: "Aftermath" },
  { key: "agents", label: "Agents" },
  { key: "terminals", label: "Terminals" },
  { key: "tests", label: "Tests" },
  { key: "orphans", label: "Orphans" },
];

export const legendParts = (totals: ResourceTotals): ReadonlyArray<LegendPart> =>
  LEGEND.filter((p) => p.key !== "orphans" || totals.orphans > 0).map((p) => ({ ...p, bytes: totals[p.key] }));

export type SortKey = "name" | "cpu" | "mem";
export interface Sort {
  readonly key: SortKey;
  readonly desc: boolean;
}
export const DEFAULT_SORT: Sort = { key: "mem", desc: true };

/** A header click: the same column flips its direction; another starts descending (Name: ascending). */
export const nextSort = (sort: Sort, key: SortKey): Sort =>
  sort.key === key ? { key, desc: !sort.desc } : { key, desc: key !== "name" };

interface Measured {
  readonly label: string;
  readonly cpu: number;
  readonly rssBytes: number;
}

const compare = (sort: Sort) => (a: Measured, b: Measured): number => {
  const by =
    sort.key === "name" ? a.label.localeCompare(b.label) : sort.key === "cpu" ? a.cpu - b.cpu : a.rssBytes - b.rssBytes;
  const signed = sort.desc ? -by : by;
  return signed !== 0 ? signed : a.label.localeCompare(b.label);
};

/** A top-level row: a workspace holding groups, or a group on its own (the app). */
export type TopRow =
  | { readonly type: "workspace"; readonly id: string; readonly label: string; readonly cpu: number; readonly rssBytes: number; readonly groups: ReadonlyArray<ResourceGroup> }
  | { readonly type: "group"; readonly id: string; readonly label: string; readonly cpu: number; readonly rssBytes: number; readonly group: ResourceGroup };

export const NO_WORKSPACE = "No workspace";

/** The table's rows: the app on its own, every other group under its workspace; all sorted by `sort`. */
export const tableRows = (groups: ReadonlyArray<ResourceGroup>, sort: Sort): ReadonlyArray<TopRow> => {
  const order = compare(sort);
  const workspaces = new Map<string, { label: string; groups: ResourceGroup[] }>();
  const top: TopRow[] = [];
  for (const g of groups) {
    if (g.kind === "app") {
      top.push({ type: "group", id: g.id, label: g.label, cpu: g.cpu, rssBytes: g.rssBytes, group: g });
      continue;
    }
    const key = g.projectId ?? "";
    const ws = workspaces.get(key) ?? { label: g.projectName ?? NO_WORKSPACE, groups: [] };
    ws.groups.push(g);
    workspaces.set(key, ws);
  }
  for (const [key, ws] of workspaces) {
    const sorted = [...ws.groups].sort(order);
    top.push({
      type: "workspace",
      id: `workspace:${key}`,
      label: ws.label,
      cpu: sorted.reduce((n, g) => n + g.cpu, 0),
      rssBytes: sorted.reduce((n, g) => n + g.rssBytes, 0),
      groups: sorted,
    });
  }
  return top.sort(order);
};

/** A group's processes, sorted by `sort` (a process's name is its label). */
export const sortedProcesses = (processes: ReadonlyArray<ResourceProcess>, sort: Sort): ReadonlyArray<ResourceProcess> =>
  [...processes]
    .map((p) => ({ p, label: p.name, cpu: p.cpu, rssBytes: p.rssBytes }))
    .sort(compare(sort))
    .map((x) => x.p);

/** The live terminals (the PTYs tab), newest first. */
export const terminalGroups = (snapshot: ResourceSnapshot | null): ReadonlyArray<ResourceGroup> =>
  (snapshot?.groups ?? []).filter((g) => g.kind === "terminal").sort((a, b) => b.startedAt - a.startedAt);

/** What a group's row can do. Stop is the board's or chat's own stop; never a raw kill but an orphan's verified stop. */
export interface GroupActions {
  readonly stop: "card" | "turn" | "orphan" | "terminal" | null;
  readonly reveal: "card" | "chat" | "terminal" | null;
}

export const groupActions = (g: ResourceGroup): GroupActions => {
  const kind: ResourceOwnerKind = g.kind;
  switch (kind) {
    case "agent":
      return {
        // StopCard interrupts only the card's live run thread: any other turn (an owner turn in the
        // card's own thread, a sub-chat) is stopped through its chat.
        stop: g.cardId !== null && g.stopsCardRun ? "card" : g.threadId !== null ? "turn" : null,
        reveal: g.cardId !== null ? "card" : g.threadId !== null ? "chat" : null,
      };
    case "test":
      return { stop: g.cardId !== null && g.stopsCardRun ? "card" : null, reveal: g.cardId !== null ? "card" : null };
    case "orphan":
      return { stop: "orphan", reveal: null };
    case "terminal":
      return { stop: g.terminalId !== null ? "terminal" : null, reveal: g.terminalId !== null ? "terminal" : null };
    case "app":
      return { stop: null, reveal: null };
  }
};

/** The status bar item's tooltip. */
export const resourcesHint = (snapshot: ResourceSnapshot): string =>
  `Aftermath memory: ${formatBytes(footprint(snapshot.totals))} of ${formatBytes(snapshot.totalMemBytes)} · agents, terminals and tests included`;
