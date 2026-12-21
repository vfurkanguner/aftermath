import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_COLUMN_PLACEMENT, type Machine, type MachineCapabilities } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, describe, expect } from "vite-plus/test";
import type { SuiteOutcome, SuiteSpec } from "../kanban/test-run.js";
import { gitTest } from "../test-support/git-test.js";
import { readWorktreeFiles, runSuiteRemotely, snapshotCommit } from "./remote-suite.js";
import type { RunnerDeps } from "./suite-host.js";
import { handleRunnerSuite } from "./suite-route.js";
import { type HeldLink, makeTestRunnerRouter, requiredRunnerOs, type TestRoute } from "./test-router.js";

/*
 * AFT-628, the board's side: a card's tree (uncommitted test files included) sent to a stand-in
 * runner host and its outcome brought back into the run's report folder; the route from the
 * project's Test placement and the Machines list.
 */

const temps: string[] = [];
const servers: Server[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const caps = (over: Partial<MachineCapabilities> = {}): MachineCapabilities => ({
  os: "darwin",
  arch: "arm64",
  osVersion: null,
  cpuModel: null,
  cores: 8,
  memTotal: 16e9,
  testSlots: { total: 3, free: 3 },
  xcode: null,
  simulators: null,
  docker: null,
  display: true,
  node: "24",
  packageManagers: [],
  services: [],
  probedAt: "2026-12-21T00:00:00.000Z",
  ...over,
});
const machine = (over: Partial<Machine>): Machine => ({ id: "x", name: "X", kind: "paired", route: null, connected: true, ...over }) as unknown as Machine;

/** A stand-in runner on loopback, held like a `HostLink`. */
const standIn = async (seen: SuiteSpec[]) => {
  const deps: RunnerDeps = {
    root: temp("runner-root-"),
    name: "Mac mini",
    sandbox: { home: temp("runner-home-"), dataDir: temp("runner-data-"), accountConfigDirs: () => [] },
    takeSlot: async () => () => undefined,
    runSuite: (spec) =>
      Effect.sync((): SuiteOutcome => {
        seen.push(spec);
        mkdirSync(spec.reportDir, { recursive: true });
        writeFileSync(join(spec.reportDir, "report.json"), "{}");
        const added = readFileSync(join(spec.cwd, "new.spec.txt"), "utf8").trim();
        return { kind: "passed", report: { added } as never };
      }),
  };
  const server = createServer((req, res) => handleRunnerSuite(req, res, deps));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  let held = 0;
  const link: HeldLink = {
    hostName: "Mac mini",
    verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1") }),
    signedHeaders: () => ({}),
    acquire: () => {
      held += 1;
      return () => (held -= 1);
    },
    settled: async () => "online",
  };
  return { link, held: () => held };
};

describe("the board's side of a runner job", () => {
  gitTest("sends the card's tree as it is now, uncommitted tests included, and keeps the report here", async () => {
    const repo = temp("card-");
    sh(repo, "init", "--quiet", "-b", "main");
    sh(repo, "config", "user.email", "t@example.com");
    sh(repo, "config", "user.name", "t");
    mkdirSync(join(repo, "e2e"));
    writeFileSync(join(repo, "e2e", "a.txt"), "a");
    sh(repo, "add", ".");
    sh(repo, "commit", "--quiet", "-m", "base");
    const base = sh(repo, "rev-parse", "HEAD");
    // The test turn's new file, never committed.
    writeFileSync(join(repo, "e2e", "new.spec.txt"), "written by the test turn\n");
    const seen: SuiteSpec[] = [];
    const host = await standIn(seen);
    const router = makeTestRunnerRouter({
      placement: () => Effect.succeed({ ...DEFAULT_COLUMN_PLACEMENT, scope: "any" }),
      machines: Effect.succeed([
        machine({ id: "me", name: "This Mac", kind: "this-mac" as never, capabilities: caps({ testSlots: { total: 2, free: 0 } }) }),
        machine({ id: "mini", name: "Mac mini", route: {} as never, capabilities: caps() }),
      ]),
      link: () => Effect.succeed(host.link),
    });
    const route = await Effect.runPromise(router.route("p1", repo));
    expect(route.kind).toBe("runner");
    const reportDir = join(temp("reports-"), "run9");
    const result = await Effect.runPromise(
      runSuiteRemotely({
        route: route as Extract<TestRoute, { kind: "runner" }>,
        worktree: repo,
        runId: "run9",
        projectId: "p1",
        projectName: "Shop",
        baseSha: base,
        projectRoot: repo,
        worktreeFiles: [],
        services: "",
        setupCommand: "",
        spec: {
          cwd: join(repo, "e2e"),
          command: "e2e run",
          outputRel: "out",
          reportDir,
          timeoutMs: 60_000,
          app: null,
          sandbox: null,
          extraEnv: {},
        },
      }),
    );
    expect(result.refused).toBeNull();
    expect(result.outcome).toMatchObject({ kind: "passed", report: { added: "written by the test turn" } });
    expect(readFileSync(join(reportDir, "report.json"), "utf8")).toBe("{}");
    expect(seen[0]!.cwd.endsWith(join("work", "run9", "e2e"))).toBe(true);
    // The card's worktree and index are as they were; the link was held only for the job.
    expect(sh(repo, "status", "--porcelain")).toBe("?? e2e/new.spec.txt");
    expect(host.held()).toBe(0);
  });

  gitTest("a clean tree is its HEAD; declared files are read from the checkout, folders walked", async () => {
    const repo = temp("clean-");
    sh(repo, "init", "--quiet", "-b", "main");
    sh(repo, "config", "user.email", "t@example.com");
    sh(repo, "config", "user.name", "t");
    writeFileSync(join(repo, ".gitignore"), ".env\nicons/\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "--quiet", "-m", "base");
    writeFileSync(join(repo, ".env"), "A=1");
    mkdirSync(join(repo, "icons"));
    writeFileSync(join(repo, "icons", "x.svg"), "<svg/>");
    expect(await snapshotCommit(repo)).toEqual({ sha: sh(repo, "rev-parse", "HEAD") });
    const files = await readWorktreeFiles(repo, [".env", "icons", "../outside", "missing"]);
    expect(files.map((f) => f.path).sort()).toEqual([".env", "icons/x.svg"]);
  });
});

describe("the Test route", () => {
  const router = (os: string[], free: number, thisMacOs = "darwin") =>
    makeTestRunnerRouter({
      placement: () => Effect.succeed({ ...DEFAULT_COLUMN_PLACEMENT, scope: "any" }),
      machines: Effect.succeed([
        machine({ id: "me", name: "This Mac", kind: "this-mac" as never, capabilities: caps({ os: thisMacOs, testSlots: { total: 2, free: 0 } }) }),
        machine({ id: "box", name: "Linux box", route: {} as never, capabilities: caps({ os: "linux", testSlots: { total: 4, free } }) }),
      ]),
      link: () => Effect.succeed(undefined),
    });

  gitTest("Aftermath's own suite (package.json: macOS only) stays off a Linux runner", async () => {
    const root = temp("own-");
    writeFileSync(join(root, "package.json"), JSON.stringify({ aftermath: { runner: { os: ["darwin"] } } }));
    expect(await requiredRunnerOs(root)).toEqual(["darwin"]);
    expect(await Effect.runPromise(router(["darwin"], 4).route("p", root))).toEqual({ kind: "this-mac" });
  });

  gitTest("a placed project with no package.json may use the Linux runner (its link down: none, falls back)", async () => {
    const root = temp("other-");
    const route = await Effect.runPromise(router([], 4).route("p", root));
    expect(route).toEqual({ kind: "none", why: "Linux box: Not connected now", fallsBack: true });
  });

  // AFT-631: what a card's change needs, from the project's `osFor` (Aftermath's platform declarations).
  const ownPackage = (root: string) =>
    writeFileSync(join(root, "package.json"), JSON.stringify({ aftermath: { runner: { os: ["darwin"], osFor: ["node", "needs-os.mjs"] } } }));
  const change = { tree: "/card/tree", baseSha: "abc1234" };

  gitTest("requiredRunnerOs asks osFor about the card's change, in the project's checkout; else the fixed os", async () => {
    const root = temp("osfor-");
    ownPackage(root);
    const asked: unknown[] = [];
    const answer = (out: string) => async (argv: ReadonlyArray<string>, cwd: string, c: { tree: string; baseSha: string }) => {
      asked.push([argv, cwd, c]);
      return out;
    };
    expect(await requiredRunnerOs(root, change, answer(`noise\n{"os":["darwin","linux"],"why":[]}\n`))).toEqual(["darwin", "linux"]);
    expect(asked).toEqual([[["node", "needs-os.mjs"], root, change]]);
    expect(await requiredRunnerOs(root, change, answer(`{"os":["darwin"],"why":["phase-1.spec.ts"]}`))).toEqual(["darwin"]);
    // A broken answer, a failing command or no change (main's whole suite): the fixed os.
    expect(await requiredRunnerOs(root, change, answer("not json"))).toEqual(["darwin"]);
    expect(await requiredRunnerOs(root, change, async () => Promise.reject(new Error("exit 1")))).toEqual(["darwin"]);
    asked.length = 0;
    expect(await requiredRunnerOs(root, undefined, answer(`{"os":["linux"]}`))).toEqual(["darwin"]);
    expect(asked).toEqual([]);
  });

  gitTest("a change of only Linux-capable work goes to the Linux runner; one with Mac work stays on the Mac", async () => {
    const root = temp("own-osfor-");
    ownPackage(root);
    const placed = (needs: string[]) =>
      makeTestRunnerRouter({
        placement: () => Effect.succeed({ ...DEFAULT_COLUMN_PLACEMENT, scope: "any" }),
        machines: Effect.succeed([
          machine({ id: "me", name: "This Mac", kind: "this-mac" as never, capabilities: caps({ os: "darwin", testSlots: { total: 2, free: 0 } }) }),
          machine({ id: "box", name: "Linux box", route: {} as never, capabilities: caps({ os: "linux", testSlots: { total: 4, free: 4 } }) }),
        ]),
        link: () => Effect.succeed(undefined),
        requiredOs: (r, c) => requiredRunnerOs(r, c, async () => JSON.stringify({ os: needs })),
      });
    // Linux-capable only: the Linux box is chosen (its link is down here, so: none, this Mac may take it).
    expect(await Effect.runPromise(placed(["darwin", "linux"]).route("p", root, change))).toEqual({
      kind: "none",
      why: "Linux box: Not connected now",
      fallsBack: true,
    });
    // Any Mac-only spec or check: never the Linux box.
    expect(await Effect.runPromise(placed(["darwin"]).route("p", root, change))).toEqual({ kind: "this-mac" });
    // Main's whole suite (no change): the fixed macOS, whatever osFor would say.
    expect(await Effect.runPromise(placed(["darwin", "linux"]).route("p", root))).toEqual({ kind: "this-mac" });
  });

  gitTest("the default placement never asks the machines", async () => {
    let asked = false;
    const r = makeTestRunnerRouter({
      placement: () => Effect.succeed(DEFAULT_COLUMN_PLACEMENT),
      machines: Effect.sync(() => {
        asked = true;
        return [];
      }),
      link: () => Effect.succeed(undefined),
    });
    expect(await Effect.runPromise(r.route("p", temp("d-")))).toEqual({ kind: "this-mac" });
    expect(asked).toBe(false);
  });
});
