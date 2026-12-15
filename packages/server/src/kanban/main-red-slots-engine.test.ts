import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_E2E_COMMAND_KEY_PREFIX, BOARD_MAX_TEST_RUNS_KEY, BOARD_SUITE_UNSANDBOXED_KEY_PREFIX } from "@aftermath/contracts";
import { Context, Effect, Fiber, Layer } from "effect";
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
import { SuiteRuns } from "../test-support/fake-suite.js";
import { gitTest } from "../test-support/git-test.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { MAIN_RED_CARDS_OPENED_LINE } from "./main-red.js";
import type { PrecheckResult } from "./precheck.js";
import { MAIN_RED_JUMP_LINE } from "./test-slots.js";

/*
 * Harness 2026-12-15 (the night of 2026-12-14/15: the "main is red" card's `board_run_e2e` timed out
 * three times waiting for a test slot behind other cards' runs). While a project's main is red, its
 * "main is red" card's e2e run goes to the front of the test-slot queue. Through the real engine and
 * suite runner, with a fake suite (no Electron) on one test slot: another card asks first, the red
 * card asks second, and the red card's run takes the freed slot first; the other card's runs after
 * it. Once the red card is done (main green), nothing is first any more. `runs.cleanup()` asserts
 * that no process of any suite outlived its run.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const stub = <T>(): T =>
  new Proxy(
    {},
    {
      get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void),
    },
  ) as T;
const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

/** An affected-tests plan; waits for the board's go, then for `<gate>/<id>` before it passes. */
const FAKE_SUITE = `${runs.guard()}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const id = path.basename(out);
const log = (ev) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ id, ...ev }) + "\\n");
const plan = process.env.E2E_PLAN_FILE;
const go = process.env.E2E_GO_FILE;
fs.mkdirSync(path.dirname(plan), { recursive: true });
fs.writeFileSync(plan + ".tmp", JSON.stringify({ wholeSuite: false, tests: 1, suiteTests: 10, reserveMs: 0 }));
fs.renameSync(plan + ".tmp", plan);
log({ ev: "planned", cwd: process.cwd() });
const when = (cond, then) => { const t = setInterval(() => { if (cond()) { clearInterval(t); then(); } }, 20); };
when(() => fs.existsSync(go), () => {
  log({ ev: "go", cwd: process.cwd() });
  when(() => fs.existsSync(path.join(process.env.FAKE_GATE, id)), () => {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 5, results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: "passed" }],
        summary: { selected: 1, passed: 1, failed: 0 } },
    }));
    process.exit(0);
  });
});
`;

type Event = { id: string; ev: string; cwd?: string };

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

gitTest(
  "harness 2026-12-15: while main is red, the main-is-red card's e2e run takes the next test slot before another card's that asked first",
  { timeout: 60_000 },
  async () => {
    const root = runs.root("main-red-slots-");
    const script = join(root, "fake-suite.cjs");
    writeFileSync(script, FAKE_SUITE);
    const log = join(root, "events.jsonl");
    writeFileSync(log, "");
    const gate = join(root, "gate");
    mkdirSync(gate);
    const events = (): Event[] =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Event);
    const has = (id: string, ev: string) => events().some((e) => e.id === id && e.ev === ev);
    /** The worktrees whose suites got their go, in order. */
    const goes = () => events().filter((e) => e.ev === "go" && e.id.startsWith("precheck-")).map((e) => e.cwd);
    const idAt = (cwd: string) => events().find((e) => e.ev === "go" && e.cwd === cwd)?.id;
    const until = (check: () => boolean, what: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 600; i++) {
          if (check()) return;
          yield* Effect.sleep(20);
        }
        return yield* Effect.die(new Error(`timed out waiting for ${what}`));
      });

    // One project, two cards with a worktree each: an ordinary card and the "main is red" card.
    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    const tree = (name: string) => {
      git(proj, "worktree", "add", "-q", `.aftermath/worktrees/${name}`, "-b", `aftermath/${name}`);
      const path = join(proj, ".aftermath", "worktrees", name);
      writeFileSync(join(path, "app.ts"), `export const a = "${name}";\n`);
      return path;
    };
    const otherTree = tree("other");
    // Its change has a test of its own: its Test run goes straight to the suite (no test-writing turn).
    mkdirSync(join(otherTree, "e2e"));
    writeFileSync(join(otherTree, "e2e", "ports.spec.ts"), "// the card's own test\n");
    const redTree = tree("red");
    const command = `FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`;

    await runs.run(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "proj", path: proj });
        mkdirSync(join(root, "main"));
        const nightly = yield* Projects.insertOrGet({ name: "nightly", path: join(root, "main") });
        for (const id of [project.id, nightly.id]) {
          yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, id), command);
          yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, id), SUITE_UNSANDBOXED_ON);
        }
        yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "1");
        const card = (id: string, title: string, path: string, opened: boolean) =>
          Effect.gen(function* () {
            yield* Cards.insert({
              id,
              projectId: project.id,
              column: "in_progress",
              rank: id === "red" ? "a0" : "a1",
              title,
              description: "",
              agent: "claude",
              model: "m",
              permissionMode: "auto",
              accountId: "claude-default",
              ...(opened ? { createdByTask: { label: "Board", runId: null } } : {}),
            });
            // The board's own "main is red" card: what holds the project's merges.
            if (opened) yield* CardActivity.add(id, MAIN_RED_CARDS_OPENED_LINE);
            yield* Worktrees.insert({
              id: `wt-${id}`,
              projectId: project.id,
              cardId: id,
              threadId: null,
              path,
              branch: `aftermath/${id}`,
              baseRef: "refs/heads/main",
              baseSha,
              baseDirty: false,
              state: "active",
            });
          });
        yield* card("other", "Status bar ports", otherTree, false);
        yield* card("red", "main is red: phase-14-git-panel", redTree, true);
        const engine = Context.get(
          yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
          KanbanEngine,
        );
        const precheck = (cardId: string) =>
          engine.runPrecheckFor({ runId: `run-${cardId}`, cardId, projectId: project.id, kind: "first", agentLabel: "Claude" });
        const resultOf = (out: { readonly refused: string } | { readonly result: PrecheckResult }): PrecheckResult => {
          if ("refused" in out) throw new Error(`refused: ${out.refused}`);
          return out.result;
        };

        // The one test slot is busy (another project's nightly suite).
        const m1dir = join(root, "main-m1");
        mkdirSync(m1dir);
        const m1 = yield* Effect.forkChild(engine.runMainSuite({ projectId: nightly.id, id: "m1", dir: m1dir, onWaiting: () => Effect.void }));
        yield* until(() => has("m1", "go"), "the nightly's go");

        // The ordinary card asks first, the red card second: both wait for the slot.
        const other = yield* Effect.forkChild(precheck("other"));
        // (A waiting run starts no suite until it has a slot: the order is the order of the calls.)
        yield* Effect.sleep(1500);
        const red = yield* Effect.forkChild(precheck("red"));
        yield* until(() => engine.mainRedSlotOf("red") !== null, "the red card's run waiting");
        yield* Effect.sleep(300);
        expect(goes()).toEqual([]);
        // The board shows where each stands: the red card first; the other is no red card's run.
        expect(engine.mainRedSlotOf("red")).toMatchObject({ standing: "first" });
        expect(engine.mainRedSlotOf("other")).toBeNull();

        // The slot frees: the red card's run takes it, though it asked second.
        writeFileSync(join(gate, "m1"), "");
        expect((yield* Fiber.join(m1)).kind).toBe("passed");
        yield* until(() => goes().length === 1, "the next run's go");
        expect(goes()).toEqual([redTree]);
        yield* Effect.sleep(300);
        expect(goes()).toEqual([redTree]);
        // Its activity says it jumped the queue.
        const lines = (yield* CardActivity.list("red", 50)).map((a) => a.text);
        expect(lines).toContain(MAIN_RED_JUMP_LINE);

        // The red card's run ends: the other card's run starts next.
        writeFileSync(join(gate, idAt(redTree)!), "");
        expect(resultOf(yield* Fiber.join(red))).toMatchObject({ result: "passed" });
        yield* until(() => goes().length === 2, "the other card's go");
        expect(goes()).toEqual([redTree, otherTree]);
        writeFileSync(join(gate, idAt(otherTree)!), "");
        expect(resultOf(yield* Fiber.join(other))).toMatchObject({ result: "passed" });
        expect(engine.testRunsRunning()).toBe(0);

        // Another card's Test stage run while main is red: held, though the test slot is free.
        yield* engine.move({ cardId: "other", toColumn: "test", toIndex: 0, confirmInterrupt: false });
        yield* until(() => engine.mainRedSlotOf("other")?.standing === "held", "the other card's Test run queued and held");
        yield* engine.promoteQueued;
        yield* Effect.sleep(500);
        expect(engine.mainRedSlotOf("other")).toMatchObject({ standing: "held" });
        expect(engine.testRunsRunning()).toBe(0);
        const planned = () => events().filter((e) => e.ev === "planned" && e.cwd === otherTree).length;
        expect(planned()).toBe(1);

        // The fix merged (main green): the red card is Done and no longer first in anything; the
        // held Test run starts with the next promotion (the merge queue's land calls it).
        yield* Cards.move("red", "done", "a0");
        yield* engine.promoteQueued;
        expect(engine.mainRedSlotOf("red")).toBeNull();
        yield* until(() => planned() === 2, "the held Test run's suite once main is green");
        expect(engine.mainRedSlotOf("other")).toBeNull();
        // Its suite ends (no process outlives it).
        yield* until(() => (events().filter((e) => e.ev === "go" && e.cwd === otherTree).length === 2), "the Test run's go");
        const testId = events().filter((e) => e.ev === "go" && e.cwd === otherTree)[1]!.id;
        writeFileSync(join(gate, testId), "");
        yield* until(() => engine.testRunsRunning() === 0, "the Test run's suite over");
      }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
    );
  },
);
