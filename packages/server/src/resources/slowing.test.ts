import type { ResourceGroup } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { slowingWork } from "./slowing.js";

const GB = 1024 ** 3;
const group = (over: Partial<ResourceGroup>): ResourceGroup => ({
  id: "g",
  kind: "agent",
  label: "",
  projectId: null,
  projectName: null,
  cwd: null,
  cardId: null,
  stopsCardRun: false,
  threadId: null,
  terminalId: null,
  agent: "claude",
  rootPid: 1,
  startedAt: 0,
  cpu: 0,
  rssBytes: 0,
  processes: [],
  ...over,
});
const at = (pressure: Parameters<typeof slowingWork>[0]["pressure"], groups: ReadonlyArray<ResourceGroup>) =>
  slowingWork({ pressure, groups, totalMemBytes: 16 * GB, cpus: 10, rootOf: (id) => (id === "child" ? "a" : id) });

describe("whose work slows the machine", () => {
  const heavy = [group({ threadId: "a", cpu: 400, rssBytes: 3 * GB }), group({ threadId: "b", cpu: 300, rssBytes: 2 * GB })];

  test("a machine under no pressure has none, however much its agents use", () => {
    expect(at(null, heavy)).toEqual([]);
  });

  test("a high load is theirs once they take half of the CPUs", () => {
    expect(at("load", heavy)).toEqual([
      { threadId: "a", cardId: null },
      { threadId: "b", cardId: null },
    ]);
    expect(at("load", [group({ threadId: "a", cpu: 490 })])).toEqual([]);
  });

  test("memory pressure is theirs once they hold a quarter of the memory, whatever their CPU", () => {
    expect(at("memory-pressure", heavy)).toHaveLength(2);
    expect(at("memory-pressure", [group({ threadId: "a", cpu: 1000, rssBytes: 3 * GB })])).toEqual([]);
  });

  test("the app, terminals and leftovers are never agents' work", () => {
    expect(at("load", [group({ kind: "app", cpu: 900 }), group({ kind: "terminal", threadId: "a", cpu: 900 }), group({ kind: "orphan", cardId: "c", cpu: 900 })])).toEqual([]);
  });

  test("a card with its tests is one, a thread with its helper is one, and an idle one is not named", () => {
    expect(
      at("load", [
        group({ threadId: "run", cardId: "c", cpu: 200 }),
        group({ kind: "test", cardId: "c", cpu: 300 }),
        group({ threadId: "a", cpu: 100 }),
        group({ threadId: "child", cpu: 100 }),
        group({ threadId: "idle", cpu: 1 }),
      ]),
    ).toEqual([
      { threadId: null, cardId: "c" },
      { threadId: "a", cardId: null },
    ]);
  });
});
