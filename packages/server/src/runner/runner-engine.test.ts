import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { BOARD_E2E_COMMAND_KEY_PREFIX, BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, type RunnerSuiteJob } from "@aftermath/contracts";
import { Context, Effect, Layer } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Worktrees from "../db/worktrees.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "../kanban/e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "../kanban/engine.js";
import type { PrecheckResult } from "../kanban/precheck.js";
import { runSuite, type SuiteSpec } from "../kanban/test-run.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { gitTest } from "../test-support/git-test.js";
import { type RunnerLink, sendRunnerJob } from "./suite-client.js";
import type { RunnerDeps } from "./suite-host.js";
import { handleRunnerSuite } from "./suite-route.js";
import type { TestRoute } from "./test-router.js";

/*
 * AFT-628 through the engine: a card's pre-review run whose project's Test column is placed on a
 * runner goes to a second host (a stand-in: the runner's route on loopback in this process, with
 * the real suite runner and git), never taking this Mac's test slot; its report comes back into
 * the card's worktree. A runner that cannot prepare the tree is the harness's error, or runs here
 * when this Mac may run the column.
 */

const runs = new SuiteRuns();
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const stub = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void) }) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

/** Passes when the tree's app.ts is the card's (`a = 2`); logs where it ran. */
const FAKE_SUITE = `${runs.guard()}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cwd: process.cwd() }) + "\\n");
const card = fs.readFileSync(path.join(process.cwd(), "app.ts"), "utf8").includes("a = 2");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
  schemaVersion: "report-1",
  run: { durationMs: 5, results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: card ? "passed" : "failed" }],
    summary: { selected: 1, passed: card ? 1 : 0, failed: card ? 0 : 1 } },
}));
process.exit(card ? 0 : 1);
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

gitTest("a pre-review run placed on a runner runs on the second host, on its slots, and reports back", { timeout: 60_000 }, async () => {
  const root = realpathSync(runs.root("runner-engine-"));
  const script = join(root, "fake-suite.cjs");
  writeFileSync(script, FAKE_SUITE);
  const log = join(root, "events.jsonl");
  writeFileSync(log, "");
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo = join(proj, ".aftermath", "worktrees", "t");
  // The card's change, still uncommitted: the runner gets it all the same.
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");

  await runs.run(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "card", path: proj });
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), `FAKE_LOG='${log}' '${process.execPath}' '${script}'`);
      yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, project.id), SUITE_UNSANDBOXED_ON);
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: repo,
        branch: "aftermath/t",
        baseRef: "refs/heads/main",
        baseSha,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );

      // The second host: the runner's route, its own data folder, the real suite runner.
      const localSlotsDuringRun: number[] = [];
      const runnerRoot = join(root, "runner-host");
      const deps: RunnerDeps = {
        root: runnerRoot,
        name: "Mac mini",
        sandbox: { home: join(root, "runner-home"), dataDir: root, accountConfigDirs: () => [] },
        takeSlot: async () => () => undefined,
        runSuite: (spec: SuiteSpec) =>
          Effect.suspend(() => {
            localSlotsDuringRun.push(engine.testRunsRunning());
            return runSuite(spec);
          }),
      };
      const server = createServer((req, res) => handleRunnerSuite(req, res, deps));
      servers.push(server);
      yield* Effect.promise(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", r)));
      const port = (server.address() as AddressInfo).port;
      const link: RunnerLink = { hostName: "Mac mini", verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1") }), signedHeaders: () => ({}) };
      let route: TestRoute = {
        kind: "runner",
        machineId: "mini",
        name: "Mac mini",
        fallsBack: false,
        send: (job: RunnerSuiteJob, bundle: string, signal: AbortSignal) => sendRunnerJob(link, job, bundle, { signal }),
      };
      engine.setTestRunner({ route: () => Effect.succeed(route) });

      const precheck = (runId: string) =>
        engine.runPrecheckFor({ runId, cardId: "card-1", projectId: project.id, kind: "first", agentLabel: "Claude" }).pipe(
          Effect.map((out): PrecheckResult => {
            if ("refused" in out) throw new Error(`refused: ${out.refused}`);
            return out.result;
          }),
        );

      // On the runner: the card's uncommitted change passes there; this Mac's slots stay free.
      const passed = yield* precheck("run-1");
      expect(passed).toMatchObject({ result: "passed", passed: 1 });
      const cwds = readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { cwd: string }).cwd);
      expect(cwds).toHaveLength(1);
      expect(cwds[0]!.startsWith(realpathSync(runnerRoot))).toBe(true);
      expect(localSlotsDuringRun).toEqual([0]);
      // The report is back in the card's worktree, where the agent reads it.
      expect(passed.reportPath?.startsWith(repo)).toBe(true);
      expect(existsSync(passed.reportPath!)).toBe(true);
      const activity = yield* CardActivity.list("card-1", 20);
      expect(activity.some((a) => a.text === "Test (e2e): runs on Mac mini")).toBe(true);

      // A runner that cannot prepare the tree, and this Mac may not run the column: the harness's error.
      route = {
        ...route,
        send: async () => ({ kind: "refused", runner: "Mac mini", stage: "install", message: "pnpm: not found" }),
      };
      const refused = yield* precheck("run-2");
      expect(refused.result).toBe("error");
      expect(refused.summary).toContain("Test on Mac mini: the runner could not install the dependencies: pnpm: not found");

      // …and when this Mac may: it runs here instead, and the card says so.
      route = { ...route, fallsBack: true };
      const here = yield* precheck("run-3");
      expect(here).toMatchObject({ result: "passed" });
      const last = readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { cwd: string }).cwd);
      expect(last.at(-1)).toBe(repo);
      const after = yield* CardActivity.list("card-1", 20);
      expect(after.some((a) => a.text.includes("runs on this Mac instead"))).toBe(true);

      // Review of AFT-628 (finding 3): this machine as a runner. With its one slot held, a job
      // that waits and is cancelled leaves its place: no slot is held for nobody afterwards.
      const held: Array<() => void> = [];
      for (let i = 0; i < engine.slotState().limit; i++) {
        const r = yield* Effect.promise(() => engine.holdRunnerSlot({ runId: `job-a${i}`, maxMs: 60_000 }));
        expect(r).not.toBeNull();
        held.push(r!);
      }
      const cancel = new AbortController();
      const waiting = engine.holdRunnerSlot({ runId: "job-b", maxMs: 60_000, signal: cancel.signal });
      yield* Effect.sleep(50);
      cancel.abort();
      expect(yield* Effect.promise(() => waiting)).toBeNull();
      for (const r of held) r();
      yield* Effect.sleep(50);
      expect(engine.testRunsRunning()).toBe(0);
      const next = yield* Effect.promise(() => engine.holdRunnerSlot({ runId: "job-c", maxMs: 1_000 }));
      expect(next).not.toBeNull();
      next!();
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});
