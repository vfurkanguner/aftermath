import type { ResourceGroup } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  DEFAULT_SORT,
  NO_WORKSPACE,
  formatBytes,
  formatCpu,
  formatUptime,
  groupActions,
  legendParts,
  nextSort,
  sortedProcesses,
  tableRows,
} from "./resources-model";

const MB = 1024 * 1024;

const group = (over: Partial<ResourceGroup> & Pick<ResourceGroup, "id" | "kind" | "label">): ResourceGroup => ({
  projectId: null,
  projectName: null,
  cwd: null,
  cardId: null,
  stopsCardRun: false,
  threadId: null,
  terminalId: null,
  agent: null,
  rootPid: 100,
  startedAt: 0,
  cpu: 0,
  rssBytes: 0,
  processes: [],
  ...over,
});

describe("resources words", () => {
  test("bytes read like the reference: MB below a gigabyte, one decimal below 10 GB", () => {
    expect(formatBytes(0)).toBe("0 MB");
    expect(formatBytes(9 * MB)).toBe("9 MB");
    expect(formatBytes(846 * MB)).toBe("846 MB");
    expect(formatBytes(1.24 * 1024 * MB)).toBe("1.2 GB");
    expect(formatBytes(2 * 1024 * MB)).toBe("2 GB");
    expect(formatBytes(24 * 1024 * MB)).toBe("24 GB");
  });

  test("cpu: none, under one percent, rounded", () => {
    expect(formatCpu(0)).toBe("0%");
    expect(formatCpu(0.4)).toBe("<1%");
    expect(formatCpu(12.6)).toBe("13%");
    expect(formatCpu(180)).toBe("180%");
  });

  test("uptime", () => {
    expect(formatUptime(45_000)).toBe("45s");
    expect(formatUptime(12 * 60_000)).toBe("12m");
    expect(formatUptime(3 * 3_600_000 + 5 * 60_000)).toBe("3h 5m");
    expect(formatUptime(2 * 86_400_000 + 4 * 3_600_000)).toBe("2d 4h");
  });

  test("the legend shows Orphans only when there are some", () => {
    const totals = { app: 1, agents: 2, terminals: 3, tests: 4, orphans: 0 };
    expect(legendParts(totals).map((p) => p.label)).toEqual(["Aftermath", "Agents", "Terminals", "Tests"]);
    expect(legendParts({ ...totals, orphans: 5 }).map((p) => p.label)).toContain("Orphans");
  });
});

describe("resources table", () => {
  const app = group({ id: "app", kind: "app", label: "Aftermath", rssBytes: 846 * MB, cpu: 0.5 });
  const term = group({ id: "terminal:t1", kind: "terminal", label: "Terminal 1", projectId: "p1", projectName: "web", rssBytes: 9 * MB, terminalId: "t1" });
  const agent = group({ id: "agent:th", kind: "agent", label: "Fix it", projectId: "p1", projectName: "web", rssBytes: 300 * MB, cpu: 40, threadId: "th", cardId: "c1" });
  const orphan = group({ id: "orphan:9:1", kind: "orphan", label: "node", rssBytes: 50 * MB });

  test("the app stands alone, other groups sit under their workspace, by memory first", () => {
    const rows = tableRows([term, app, agent, orphan], DEFAULT_SORT);
    expect(rows.map((r) => r.label)).toEqual(["Aftermath", "web", NO_WORKSPACE]);
    const ws = rows[1];
    expect(ws?.type).toBe("workspace");
    if (ws?.type !== "workspace") return;
    expect(ws.groups.map((g) => g.id)).toEqual(["agent:th", "terminal:t1"]);
    expect(ws.rssBytes).toBe(309 * MB);
    expect(ws.cpu).toBe(40);
  });

  test("sorting by cpu and by name", () => {
    expect(tableRows([term, app, agent], { key: "cpu", desc: true }).map((r) => r.label)).toEqual(["web", "Aftermath"]);
    expect(tableRows([term, app, agent], { key: "name", desc: false }).map((r) => r.label)).toEqual(["Aftermath", "web"]);
  });

  test("a header click flips its own column, a new column starts descending (name ascending)", () => {
    expect(nextSort(DEFAULT_SORT, "mem")).toEqual({ key: "mem", desc: false });
    expect(nextSort(DEFAULT_SORT, "cpu")).toEqual({ key: "cpu", desc: true });
    expect(nextSort(DEFAULT_SORT, "name")).toEqual({ key: "name", desc: false });
  });

  test("processes sort by the same column", () => {
    const procs = [
      { pid: 2, ppid: 1, name: "b", cpu: 1, rssBytes: 10, startedAt: 0 },
      { pid: 3, ppid: 1, name: "a", cpu: 5, rssBytes: 5, startedAt: 0 },
    ];
    expect(sortedProcesses(procs, DEFAULT_SORT).map((p) => p.pid)).toEqual([2, 3]);
    expect(sortedProcesses(procs, { key: "cpu", desc: true }).map((p) => p.pid)).toEqual([3, 2]);
  });

  test("actions: a card run stops its card, a thread its turn, an orphan its verified stop, the app nothing", () => {
    expect(groupActions({ ...agent, stopsCardRun: true })).toEqual({ stop: "card", reveal: "card" });
    // A card-thread chat turn with no live run (or beside another live run): its chat's stop, not StopCard.
    expect(groupActions(agent)).toEqual({ stop: "turn", reveal: "card" });
    expect(groupActions({ ...agent, cardId: null })).toEqual({ stop: "turn", reveal: "chat" });
    expect(groupActions(orphan)).toEqual({ stop: "orphan", reveal: null });
    expect(groupActions(group({ id: "test:5", kind: "test", label: "e2e" }))).toEqual({ stop: null, reveal: null });
    expect(groupActions(group({ id: "test:6", kind: "test", label: "e2e", cardId: "c1", stopsCardRun: true }))).toEqual({ stop: "card", reveal: "card" });
    expect(groupActions(group({ id: "test:7", kind: "test", label: "e2e", cardId: "c1" }))).toEqual({ stop: null, reveal: "card" });
    expect(groupActions(term)).toEqual({ stop: "terminal", reveal: "terminal" });
    expect(groupActions(app)).toEqual({ stop: null, reveal: null });
  });
});
