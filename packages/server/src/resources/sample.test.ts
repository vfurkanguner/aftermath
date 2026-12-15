import { describe, expect, it } from "vite-plus/test";
import { attributeProcesses, isLeftover, namesAftermathPlace, type Owners, parseArgsRows, parseResourceRows, type ResourceRow } from "./sample.js";

const START = "Mon Dec 15 10:00:00 2026";

describe("parseResourceRows", () => {
  it("reads pid, ppid, rss (KB → bytes), %cpu, lstart and the executable's basename", () => {
    const out = [
      `  501     1  866304   3.4 ${START} /Applications/Aftermath.app/Contents/MacOS/Aftermath`,
      `  502   501  120000   0.0 ${START} /Applications/Aftermath.app/Contents/Frameworks/Aftermath Helper (Renderer).app/Contents/MacOS/Aftermath Helper (Renderer)`,
      `  900   502    9216 102,5 ${START} -zsh`,
    ].join("\n");
    const rows = parseResourceRows(out);
    expect(rows).toEqual([
      { pid: 501, ppid: 1, rssBytes: 866304 * 1024, cpu: 3.4, startedAt: Date.parse(START), name: "Aftermath" },
      { pid: 502, ppid: 501, rssBytes: 120000 * 1024, cpu: 0, startedAt: Date.parse(START), name: "Aftermath Helper (Renderer)" },
      { pid: 900, ppid: 502, rssBytes: 9216 * 1024, cpu: 102.5, startedAt: Date.parse(START), name: "-zsh" },
    ]);
  });

  it("skips headers, blank and unreadable lines", () => {
    expect(parseResourceRows(`  PID  PPID RSS %CPU STARTED COMM\n\n  12 1 x 0.0 ${START} a\n  13 1 5 0.0 not a date b`)).toEqual([]);
  });
});

describe("parseArgsRows", () => {
  it("maps each pid to its command line", () => {
    const args = parseArgsRows("  1 /sbin/launchd\n 42 node /tmp/ae2e-main-1-abc/suite.cjs --output x\n");
    expect(args.get(42)).toBe("node /tmp/ae2e-main-1-abc/suite.cjs --output x");
    expect(args.get(1)).toBe("/sbin/launchd");
  });
});

describe("namesAftermathPlace", () => {
  it("recognises card worktrees, e2e temp dirs, run output dirs and fake suites", () => {
    expect(namesAftermathPlace("node /Users/x/repo/.aftermath/worktrees/my-card/node_modules/.bin/vite")).toBe(true);
    expect(namesAftermathPlace("node /private/tmp/ae2e-main-1-abc/x.js")).toBe(true);
    expect(namesAftermathPlace("node /repo/.aftermath/e2e/run-1/server.js")).toBe(true);
    expect(namesAftermathPlace("node /tmp/whole-suite-AbC123/suite.cjs --output o")).toBe(true);
    expect(namesAftermathPlace("/usr/bin/vim notes.txt")).toBe(false);
  });
});

const row = (pid: number, ppid: number, rssKb = 1, cpu = 0): ResourceRow => ({
  pid,
  ppid,
  rssBytes: rssKb * 1024,
  cpu,
  startedAt: 1_000,
  name: `p${pid}`,
});

/*
 * launchd(1)
 * ├─ 100 Electron main ─ 101 renderer
 * │                    └ 110 server ─ 200 claude (thread T) ─ 201 bash ─ 202 node
 * │                               ├ 300 zsh (terminal X) ─ 301 vim
 * │                               └ 400 suite (test, card worktree) ─ 401 electron under test
 * ├─ 500 orphan node in a card worktree ─ 501 its child
 * └─ 600 an unrelated app
 */
const ROWS = [
  row(1, 0),
  row(100, 1, 500),
  row(101, 100, 200),
  row(110, 100, 100),
  row(200, 110, 300, 10),
  row(201, 200, 5),
  row(202, 201, 50, 20),
  row(300, 110, 9),
  row(301, 300, 4),
  row(400, 110, 40),
  row(401, 400, 400),
  row(500, 1, 80),
  row(501, 500, 20),
  row(600, 1, 999),
];
const ARGS = new Map([
  [500, "node /repo/.aftermath/worktrees/old-card/node_modules/.bin/vite"],
  [600, "/Applications/Other.app/Contents/MacOS/Other"],
]);
const OWNERS: Owners = {
  appRoots: [100, 110],
  tests: [{ rootPid: 400, cwd: "/repo/.aftermath/worktrees/card/e2e" }],
  agents: [{ pid: 200, threadId: "T" }],
  terminals: [{ pid: 300, terminalId: "X" }],
};

const pids = (tree: { readonly processes: ReadonlyArray<ResourceRow> } | undefined) => tree?.processes.map((p) => p.pid).sort((a, b) => a - b);

describe("attributeProcesses", () => {
  const trees = attributeProcesses(ROWS, ARGS, OWNERS);
  const of = (kind: string) => trees.filter((t) => t.kind === kind);

  it("gives an agent child and everything below it to the agent's thread", () => {
    const [agent] = of("agent");
    expect(agent).toMatchObject({ kind: "agent", rootPid: 200, threadId: "T" });
    expect(pids(agent)).toEqual([200, 201, 202]);
  });

  it("gives a terminal's shell and its children to the terminal", () => {
    const [terminal] = of("terminal");
    expect(terminal).toMatchObject({ terminalId: "X" });
    expect(pids(terminal)).toEqual([300, 301]);
  });

  it("gives a board test run's tree to the test, with its cwd", () => {
    const [test] = of("test");
    expect(test).toMatchObject({ rootPid: 400, cwd: "/repo/.aftermath/worktrees/card/e2e" });
    expect(pids(test)).toEqual([400, 401]);
  });

  it("gives the app the Electron main, its helpers and the server, never an owner's tree", () => {
    const [app] = of("app");
    expect(pids(app)).toEqual([100, 101, 110]);
  });

  it("marks an orphan naming an Aftermath place, with its children, and leaves other apps out", () => {
    const orphans = of("orphan");
    expect(orphans).toHaveLength(1);
    expect(orphans[0]?.rootPid).toBe(500);
    expect(pids(orphans[0])).toEqual([500, 501]);
    expect(trees.some((t) => t.processes.some((p) => p.pid === 600))).toBe(false);
  });

  it("attributes each process at most once", () => {
    const all = trees.flatMap((t) => t.processes.map((p) => p.pid));
    expect(new Set(all).size).toBe(all.length);
  });

  it("keeps an inner owner whatever the claim order (an agent below a test's tree)", () => {
    const nested = attributeProcesses([row(10, 1), row(11, 10), row(12, 11)], new Map(), {
      appRoots: [],
      tests: [{ rootPid: 10, cwd: "/x" }],
      agents: [{ pid: 11, threadId: "A" }],
      terminals: [],
    });
    expect(pids(nested.find((t) => t.kind === "test"))).toEqual([10]);
    expect(pids(nested.find((t) => t.kind === "agent"))).toEqual([11, 12]);
  });

  it("skips owners whose root has exited", () => {
    const gone = attributeProcesses([row(10, 1)], new Map(), {
      appRoots: [10],
      tests: [{ rootPid: 77, cwd: "/x" }],
      agents: [{ pid: 78, threadId: null }],
      terminals: [{ pid: 79, terminalId: "Y" }],
    });
    expect(gone.map((t) => t.kind)).toEqual(["app"]);
  });

  it("never marks an app opened from a card worktree (an app bundle's executable) as an orphan", () => {
    const electron = "/Volumes/D/repo/.aftermath/worktrees/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .";
    expect(isLeftover(electron)).toBe(false);
    expect(isLeftover("node /repo/.aftermath/worktrees/x/node_modules/.bin/vite")).toBe(true);
    const trees = attributeProcesses([row(10, 1), row(11, 10)], new Map([[10, electron]]), {
      appRoots: [],
      tests: [],
      agents: [],
      terminals: [],
    });
    expect(trees).toEqual([]);
  });

  it("does not take an app-owned process naming a worktree for an orphan", () => {
    const owned = attributeProcesses([row(10, 1), row(11, 1)], new Map([[10, "node /r/.aftermath/worktrees/c/x"]]), {
      appRoots: [10],
      tests: [],
      agents: [],
      terminals: [],
    });
    expect(owned.map((t) => t.kind)).toEqual(["app"]);
  });
});
