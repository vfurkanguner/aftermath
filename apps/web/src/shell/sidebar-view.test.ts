import type { Project, Thread } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import type { SidebarNode } from "./sidebar-tree";
import {
  dateGroupOf,
  DEFAULT_VIEW,
  effectiveView,
  filterNodes,
  filterText,
  laterChoices,
  laterText,
  orderNodes,
  parseThreadsView,
  projectGroups,
  statusGroupOf,
  statusGroups,
} from "./sidebar-view";

const NOW = new Date(2026, 11, 9, 14, 0).getTime(); // a Wednesday
const ago = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
const thread = (id: string, over: Partial<Thread> = {}): Thread =>
  ({ id, projectId: "p1", title: id, agent: "claude", status: "idle", hidden: false, parentThreadId: null, createdAt: ago(1), updatedAt: ago(1), lastTurnErrored: false, ...over }) as unknown as Thread;
const node = (id: string, over: Partial<Thread> = {}, children: Thread[] = []): SidebarNode => ({ thread: thread(id, over), children });

describe("the stored view", () => {
  test("the old Projects tab becomes group by project; a bad value the plain list", () => {
    expect(parseThreadsView(null, "projects").groupBy).toBe("project");
    expect(parseThreadsView(null, "recents")).toEqual(DEFAULT_VIEW);
    expect(parseThreadsView("{oops")).toEqual(DEFAULT_VIEW);
    expect(parseThreadsView('{"groupBy":"x","statuses":["idle","y"],"archived":1}')).toEqual({ ...DEFAULT_VIEW, statuses: ["idle"] });
  });
  test("a project that is not here filters nothing", () => {
    expect(effectiveView({ ...DEFAULT_VIEW, projectIds: ["gone"] }, new Set(["p1"])).projectIds).toEqual([]);
  });
});

test("filters: status, project and agent hold together; a child's state counts", () => {
  const nodes = [node("a", { status: "running" }), node("b", { agent: "codex" }), node("c", {}, [thread("k", { status: "awaiting-approval", agent: "codex" })])];
  const ids = (v: object) => filterNodes(nodes, { ...DEFAULT_VIEW, ...v }).map((n) => n.thread.id);
  expect(ids({})).toEqual(["a", "b", "c"]);
  expect(ids({ statuses: ["running"] })).toEqual(["a"]);
  expect(ids({ statuses: ["needs-you", "running"] })).toEqual(["a", "c"]);
  expect(ids({ agents: ["codex"], statuses: ["idle"] })).toEqual(["b"]);
  expect(filterText([])).toBe("All");
  expect(filterText(["Running"])).toBe("Running");
  expect(filterText(["a", "b"])).toBe("2 selected");
});

test("sorting: what runs comes first by activity only", () => {
  const nodes = [node("b 10", { createdAt: ago(3) }), node("b 9", { createdAt: ago(1), updatedAt: ago(5), status: "running" }), node("a", { createdAt: ago(2), updatedAt: ago(9) })];
  expect(orderNodes(nodes, "activity")).toEqual(["b 9", "b 10", "a"]);
  expect(orderNodes(nodes, "name")).toEqual(["a", "b 9", "b 10"]);
  expect(orderNodes(nodes, "created")).toEqual(["b 9", "a", "b 10"]);
});

test("sorting by hand: placed threads in their places, the others before them; Pinned keeps it by activity too", () => {
  const pinnedAt = ago(1);
  const nodes = [node("a", { position: 2 }), node("b", { position: 1 }), node("new", {}), node("runs", { status: "running", position: 3 })];
  expect(orderNodes(nodes, "manual")).toEqual(["new", "b", "a", "runs"]);
  expect(orderNodes(nodes, "activity")[0]).toBe("runs");
  const pinned = nodes.map((n) => ({ ...n, thread: { ...n.thread, pinnedAt } }));
  expect(orderNodes(pinned, "activity")).toEqual(["new", "b", "a", "runs"]);
});

describe("status groups", () => {
  const at = (over: Partial<Thread>) => statusGroupOf(node("t", over), NOW);
  test("what waits or runs shows there whatever its mark", () => {
    const triage = { state: "done", at: ago(0) } as const;
    expect(at({ status: "awaiting-approval", triage })).toBe("needs-you");
    expect(at({ status: "running", triage })).toBe("working");
  });
  test("done holds until something changes, or by itself after a week", () => {
    expect(at({ triage: { state: "done", at: ago(0.5) } })).toBe("done");
    expect(at({ triage: { state: "done", at: ago(2) } })).toBe("to-read");
    expect(at({ updatedAt: ago(24 * 8) })).toBe("done");
  });
  test("later holds until its time even through activity; without a time until activity", () => {
    expect(at({ triage: { state: "later", at: ago(5), until: ago(-1) } })).toBe("later");
    expect(at({ triage: { state: "later", at: ago(5), until: ago(0.1) } })).toBe("to-read");
    expect(at({ triage: { state: "later", at: ago(0.5) } })).toBe("later");
    expect(at({ triage: { state: "later", at: ago(5) } })).toBe("to-read");
  });
  test("empty groups are left out, in the fixed order", () => {
    expect(statusGroups([node("a"), node("b", { status: "running" })], NOW).map((g) => g.key)).toEqual(["working", "to-read"]);
  });
});

test("date groups follow the calendar's days", () => {
  expect(dateGroupOf(new Date(2026, 11, 9, 0, 5).toISOString(), NOW)).toBe("Today");
  expect(dateGroupOf(new Date(2026, 11, 8, 23, 55).toISOString(), NOW)).toBe("Yesterday");
  expect(dateGroupOf(new Date(2026, 11, 3).toISOString(), NOW)).toBe("Previous 7 days");
  expect(dateGroupOf(new Date(2026, 10, 20).toISOString(), NOW)).toBe("Previous 30 days");
  expect(dateGroupOf(new Date(2026, 5, 1).toISOString(), NOW)).toBe("Older");
});

test("project groups: an empty project keeps its heading unless a filter emptied it; daily threads last", () => {
  const projects = [{ id: "g", name: "General", kind: "general" }, { id: "p1", name: "atlas" }, { id: "p2", name: "beacon" }] as unknown as Project[];
  const nodes = [node("a"), node("d", { projectId: "g" })];
  expect(projectGroups(nodes, projects, false).map((g) => g.label)).toEqual(["atlas", "beacon", "Daily threads"]);
  expect(projectGroups(nodes, projects, true).map((g) => g.label)).toEqual(["atlas", "Daily threads"]);
  expect(projectGroups([], projects, false).map((g) => g.label)).toEqual(["atlas", "beacon"]);
});

test("later choices: no evening when it is near, no Monday when tomorrow is Monday", () => {
  const ids = (d: Date) => laterChoices(d).map((c) => c.id);
  expect(ids(new Date(NOW))).toEqual(["hour", "evening", "tomorrow", "monday"]);
  expect(ids(new Date(2026, 11, 9, 17, 30))).toEqual(["hour", "tomorrow", "monday"]);
  expect(ids(new Date(2026, 11, 13, 20))).toEqual(["hour", "tomorrow"]);
  expect(laterChoices(new Date(2026, 11, 14, 8)).at(-1)?.at).toEqual(new Date(2026, 11, 21, 9));
  expect(laterText({ state: "later", at: ago(1) }, NOW)).toBe("On change");
});
