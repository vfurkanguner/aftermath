import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_MAX_TEST_RUNS_KEY,
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  PRECHECK_BUG_RUNS_PER_ROUND,
  PRECHECK_ERRORED_RUNS_PER_ROUND,
} from "@aftermath/contracts";
import { Context, Effect, Fiber, Layer } from "effect";
import { afterEach, expect, vi } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import { boardMetrics } from "../db/card-metrics.js";
import * as CardPrechecks from "../db/card-prechecks.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Worktrees from "../db/worktrees.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { gitTest } from "../test-support/git-test.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer, PRECHECK_REPORT_DIR } from "./engine.js";
import {
  PRECHECK_BUSY,
  PRECHECK_NOT_A_CARD_RUN,
  PRECHECK_SANDBOXED,
  precheckCapCopy,
  precheckErroredCapCopy,
  precheckNoTimeCopy,
  type PrecheckResult,
  precheckTimedOutCopy,
} from "./precheck.js";

/*
 * Pre-review e2e runs through the engine (2026-12-11, `board_run_e2e`): the project's E2E command
 * runs in the card's worktree through the real suite runner, on the same test slots and whole-suite
 * slot as every other suite (here the nightly's), capped per round, one at a time per card, only
 * outside the sandbox and only for a change the diff gates pass. A fake suite (no Electron) writes
 * its plan, waits for the board's go and a gate file, then writes its report. `runs.cleanup()`
 * asserts that no process of any suite outlived its run.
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

/** Plans a whole-suite run when `WHOLE=1`, else an affected one; fails when `<gate>/<id>.fail` exists. */
const FAKE_SUITE = `${runs.guard()}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const id = path.basename(out);
const log = (ev) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ id, ...ev }) + "\\n");
const plan = process.env.E2E_PLAN_FILE;
const go = process.env.E2E_GO_FILE;
const whole = process.env.WHOLE === "1";
fs.mkdirSync(path.dirname(plan), { recursive: true });
fs.writeFileSync(plan + ".tmp", JSON.stringify({ wholeSuite: whole, tests: 1, suiteTests: whole ? 1 : 10, reserveMs: 0 }));
fs.renameSync(plan + ".tmp", plan);
log({ ev: "planned", cwd: process.cwd() });
const when = (cond, then) => { const t = setInterval(() => { if (cond()) { clearInterval(t); then(); } }, 20); };
when(() => fs.existsSync(go), () => {
  log({ ev: "go", slot: JSON.parse(fs.readFileSync(go, "utf8")).slot });
  // HANG=1: one test passes, then the suite hangs in the next (AFT-521's flaky test): its report so
  // far is on disk, and it never exits on its own.
  if (process.env.HANG === "1") {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 5,
        results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: "passed" }],
        summary: { selected: 2, passed: 1, failed: 0 } },
    }));
    log({ ev: "hanging" });
    setInterval(() => {}, 1000);
    return;
  }
  // HANG=2: the suite hangs at once, with no report on disk.
  if (process.env.HANG === "2") {
    log({ ev: "hanging" });
    setInterval(() => {}, 1000);
    return;
  }
  when(() => fs.existsSync(path.join(process.env.FAKE_GATE, id)), () => {
    // ERR=1: the suite errors (exits with no report), as an errored main batch does.
    if (process.env.ERR === "1") process.exit(3);
    const fail = fs.existsSync(path.join(process.env.FAKE_GATE, id + ".fail"));
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 5,
        results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: fail ? "failed" : "passed",
          ...(fail ? { attempts: [{ error: { message: "boom: the button is missing" } }] } : {}) }],
        summary: { selected: 1, passed: fail ? 0 : 1, failed: fail ? 1 : 0 } },
    }));
    process.exit(fail ? 1 : 0);
  });
});
`;

type Event = { id: string; ev: string; slot?: string; cwd?: string };

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

gitTest(
  "a pre-review run shares the test slots and the whole-suite slot, is capped per round, one at a time per card, gated, and counted",
  { timeout: 60_000 },
  async () => {
    const root = runs.root("precheck-engine-");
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
    /** The pre-review runs' ids, in the order they started. */
    const precheckIds = () => [...new Set(events().filter((e) => e.id.startsWith("precheck-")).map((e) => e.id))];
    const until = (check: () => boolean, what: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 600; i++) {
          if (check()) return;
          yield* Effect.sleep(20);
        }
        return yield* Effect.die(new Error(`timed out waiting for ${what}`));
      });

    // The card's worktree: a linked worktree of the project's repo; its change since the base is the card's.
    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    // As the app's own exclude line does: the suite's output under `.aftermath/` is never the change.
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
    const repo = join(proj, ".aftermath", "worktrees", "t");
    writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");

    const command = (whole: boolean) => `WHOLE=${whole ? 1 : 0} FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`;

    await runs.run(
      Effect.gen(function* () {
        const card = yield* Projects.insertOrGet({ name: "card", path: proj });
        mkdirSync(join(root, "main"));
        const nightly = yield* Projects.insertOrGet({ name: "nightly", path: join(root, "main") });
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id), command(false));
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, nightly.id), command(false));
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, nightly.id), SUITE_UNSANDBOXED_ON);
        yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "1");
        yield* Cards.insert({
          id: "card-1",
          projectId: card.id,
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
          projectId: card.id,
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
        const precheck = (runId: string, kind: "first" | "fix" | "review" = "first") =>
          engine.runPrecheckFor({ runId, cardId: "card-1", projectId: card.id, kind, agentLabel: "Claude" });
        const resultOf = (out: { readonly refused: string } | { readonly result: PrecheckResult }): PrecheckResult => {
          if ("refused" in out) throw new Error(`refused: ${out.refused}`);
          return out.result;
        };
        const nightlyRun = (id: string) => {
          const dir = join(root, `main-${id}`);
          mkdirSync(dir);
          return Effect.forkChild(engine.runMainSuite({ projectId: nightly.id, id, dir, onWaiting: () => Effect.void }));
        };

        // Not a card's implement or fix run: refused. The owner's suite setting off: refused, nothing runs.
        expect(yield* precheck("run-1", "review")).toEqual({ refused: PRECHECK_NOT_A_CARD_RUN });
        expect(yield* precheck("run-1")).toEqual({ refused: PRECHECK_SANDBOXED });
        expect(events()).toEqual([]);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, card.id), SUITE_UNSANDBOXED_ON);

        // One test slot, held by the nightly: the pre-review run waits in line and starts nothing.
        const m1 = yield* nightlyRun("m1");
        yield* until(() => has("m1", "go"), "the nightly's go");
        const first = yield* Effect.forkChild(precheck("run-1"));
        yield* Effect.sleep(400);
        expect(precheckIds()).toEqual([]);
        expect(engine.testRunsRunning()).toBe(1);
        // A second call of the same card meanwhile: refused, the first one keeps its place.
        expect(yield* precheck("run-1")).toEqual({ refused: PRECHECK_BUSY });

        // The nightly ends: the pre-review run takes the slot, in the card's worktree, the Test stage's command.
        writeFileSync(join(gate, "m1"), "");
        expect((yield* Fiber.join(m1)).kind).toBe("passed");
        yield* until(() => precheckIds().length === 1 && has(precheckIds()[0]!, "go"), "the pre-review run's go");
        const p1 = precheckIds()[0]!;
        expect(events().find((e) => e.id === p1 && e.ev === "planned")?.cwd).toBe(repo);
        expect(events().find((e) => e.id === p1 && e.ev === "go")?.slot).toBe("test");
        expect(engine.testRunsRunning()).toBe(1);
        // A nightly asking now waits for it.
        const m2 = yield* nightlyRun("m2");
        yield* Effect.sleep(300);
        expect(has("m2", "planned")).toBe(false);
        writeFileSync(join(gate, `${p1}.fail`), "");
        writeFileSync(join(gate, p1), "");
        const failed = resultOf(yield* Fiber.join(first));
        expect(failed).toMatchObject({ result: "failed", failed: 1, scope: "affected tests", runsLeftThisRound: 1 });
        expect(failed.failures).toEqual([{ name: "e2e/x.spec.ts › x works", message: "boom: the button is missing" }]);
        // The report is kept in the card's worktree, where the agent can read it.
        expect(failed.reportPath).toBe(join(repo, PRECHECK_REPORT_DIR, "report.json"));
        expect(existsSync(failed.reportPath!)).toBe(true);
        yield* until(() => has("m2", "go"), "the waiting nightly's go");
        writeFileSync(join(gate, "m2"), "");
        expect((yield* Fiber.join(m2)).kind).toBe("passed");
        expect(engine.testRunsRunning()).toBe(0);

        // The whole-suite slot is one, across every suite: a whole-suite pre-review run waits for the
        // nightly's even with test slots free.
        yield* engine.setMaxTestRuns(3);
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id), command(true));
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, nightly.id), command(true));
        const engine2 = engine;
        const m3dir = join(root, "main-m3");
        mkdirSync(m3dir);
        const m3 = yield* Effect.forkChild(engine2.runMainSuite({ projectId: nightly.id, id: "m3", dir: m3dir, onWaiting: () => Effect.void }));
        yield* until(() => has("m3", "go"), "the whole nightly's go");
        expect(engine2.wholeSuiteRunning()).toBe(1);
        const second = yield* Effect.forkChild(
          engine2.runPrecheckFor({ runId: "run-1", cardId: "card-1", projectId: card.id, kind: "first", agentLabel: "Claude" }),
        );
        yield* until(() => precheckIds().length === 2, "the whole pre-review run's plan");
        const p2 = precheckIds()[1]!;
        yield* Effect.sleep(300);
        expect(has(p2, "go")).toBe(false);
        writeFileSync(join(gate, "m3"), "");
        expect((yield* Fiber.join(m3)).kind).toBe("passed");
        yield* until(() => has(p2, "go"), "the whole pre-review run's go once the nightly ends");
        expect(events().find((e) => e.id === p2 && e.ev === "go")?.slot).toBe("whole-suite");
        writeFileSync(join(gate, p2), "");
        const passed = resultOf(yield* Fiber.join(second));
        expect(passed).toMatchObject({ result: "passed", passed: 1, scope: "whole suite", runsLeftThisRound: 0 });
        expect(engine2.testRunsRunning()).toBe(0);
        expect(engine2.wholeSuiteRunning()).toBe(0);

        // The round's cap: a third run of run-1 is refused; a new round (run-2) may run again.
        expect(yield* engine2.runPrecheckFor({ runId: "run-1", cardId: "card-1", projectId: card.id, kind: "fix", agentLabel: "Claude" })).toEqual({
          refused: precheckCapCopy(2),
        });
        expect(yield* CardPrechecks.countForRun("run-1")).toBe(2);

        // A change the diff gates stop (a rule file) never runs outside the sandbox.
        writeFileSync(join(repo, "CLAUDE.md"), "be nice\n");
        git(repo, "add", "CLAUDE.md");
        git(repo, "commit", "-q", "-m", "rules");
        const gated = yield* engine2.runPrecheckFor({ runId: "run-2", cardId: "card-1", projectId: card.id, kind: "fix", agentLabel: "Claude" });
        expect("refused" in gated && gated.refused).toMatch(/^The card's changes did not pass the diff gates/);
        expect(yield* CardPrechecks.countForRun("run-2")).toBe(0);

        // Each run is in the card's activity and its test time in Metrics, marked as a pre-review run.
        const lines = (yield* CardActivity.list("card-1", 50)).map((a) => a.text);
        // AFT-595: each says what it was: the round's first unlabelled run is the card's run, the next a rerun.
        const ran = lines.filter((l) => l.includes("ran its affected e2e tests before review (asked by Claude)"));
        expect(ran).toHaveLength(2);
        expect(ran.every((l) => l.startsWith("Card's run: ") || l.startsWith("Rerun: "))).toBe(true);
        const metrics = yield* boardMetrics(card.id, null);
        const testRuns = metrics.cards.find((c) => c.cardId === "card-1")?.testRuns ?? [];
        expect(testRuns.map((r) => [r.scope, r.passed, r.precheck])).toEqual([
          ["affected", false, true],
          ["whole", true, true],
        ]);

        // The tool call itself cut off while its suite runs (the card run still live): the suite
        // stops with it, so the card's next call is not refused as busy and runs alone.
        git(repo, "rm", "-q", "CLAUDE.md");
        git(repo, "commit", "-q", "-m", "no rules");
        const cut = yield* Effect.forkChild(engine2.runPrecheckFor({ runId: "run-3", cardId: "card-1", projectId: card.id, kind: "fix", agentLabel: "Claude" }));
        yield* until(() => precheckIds().length === 3 && has(precheckIds()[2]!, "go"), "the cut-off run's go");
        yield* Fiber.interrupt(cut);
        yield* until(() => engine2.testRunsRunning() === 0 && engine2.wholeSuiteRunning() === 0, "the cut-off suite stopped");
        const again = yield* Effect.forkChild(engine2.runPrecheckFor({ runId: "run-3", cardId: "card-1", projectId: card.id, kind: "fix", agentLabel: "Claude" }));
        yield* until(() => precheckIds().length === 4 && has(precheckIds()[3]!, "go"), "the next call's go");
        writeFileSync(join(gate, precheckIds()[3]!), "");
        expect(resultOf(yield* Fiber.join(again))).toMatchObject({ result: "passed" });
      }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
    );
  },
);

gitTest(
  "harness 2026-12-14: a pre-review run answers before its turn's time limit (never hangs on a busy slot), and a bug card's round gets a third run",
  { timeout: 60_000 },
  async () => {
    const root = runs.root("precheck-deadline-");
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
    const precheckIds = () => [...new Set(events().filter((e) => e.id.startsWith("precheck-")).map((e) => e.id))];
    const until = (check: () => boolean, what: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 600; i++) {
          if (check()) return;
          yield* Effect.sleep(20);
        }
        return yield* Effect.die(new Error(`timed out waiting for ${what}`));
      });

    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
    const repo = join(proj, ".aftermath", "worktrees", "t");
    writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
    const command = `WHOLE=0 FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`;

    await runs.run(
      Effect.gen(function* () {
        const card = yield* Projects.insertOrGet({ name: "card", path: proj });
        mkdirSync(join(root, "main"));
        const nightly = yield* Projects.insertOrGet({ name: "nightly", path: join(root, "main") });
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id), command);
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, nightly.id), command);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, card.id), SUITE_UNSANDBOXED_ON);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, nightly.id), SUITE_UNSANDBOXED_ON);
        yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "1");
        yield* Cards.insert({
          id: "card-1",
          projectId: card.id,
          column: "in_progress",
          rank: "a0",
          title: "t",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          cardType: "bug",
        });
        yield* Worktrees.insert({
          id: "wt-1",
          projectId: card.id,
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
          yield* Layer.build(
            kanbanEngineLayer({ dataDir: root, pipelineDefault: false, precheckTimes: { marginMs: 100, minRunMs: 300 } }).pipe(
              Layer.provide(services),
            ),
          ),
          KanbanEngine,
        );
        const precheck = (runId: string, turnLeftMs: number | null) =>
          engine.runPrecheckFor({ runId, cardId: "card-1", projectId: card.id, kind: "first", agentLabel: "Claude", turnLeftMs });

        // The only test slot is held by the nightly. The tool used to wait for it until the turn's
        // watchdog cut the turn, so the agent never got an answer; now it answers by its deadline.
        const mdir = join(root, "main-m1");
        mkdirSync(mdir);
        const m1 = yield* Effect.forkChild(engine.runMainSuite({ projectId: nightly.id, id: "m1", dir: mdir, onWaiting: () => Effect.void }));
        yield* until(() => has("m1", "go"), "the nightly's go");
        const startedAt = Date.now();
        let answered: { readonly refused: string } | { readonly result: PrecheckResult } | undefined;
        yield* Effect.forkChild(precheck("run-1", 1_100).pipe(Effect.tap((out) => Effect.sync(() => (answered = out)))));
        for (let i = 0; i < 400 && answered === undefined; i++) yield* Effect.sleep(20);
        // Without a deadline it waited for the slot until the turn's watchdog cut the turn.
        if (answered === undefined) {
          // Let both suites end, so the failure is reported rather than hanging the test.
          writeFileSync(join(gate, "m1"), "");
          yield* until(() => precheckIds().length === 1 && has(precheckIds()[0]!, "go"), "the late pre-review run's go");
          writeFileSync(join(gate, precheckIds()[0]!), "");
          yield* until(() => answered !== undefined, "the late answer");
          return yield* Effect.die(new Error("board_run_e2e did not return within 8 s of a 1.1 s turn deadline (the slot was busy)"));
        }
        const timedOut = answered;
        // Review of AFT-524: it says it was still waiting for a slot, and what held it.
        const held = "every test slot (1) is held: main's whole-suite run m1 (for 0 min)";
        expect(timedOut).toEqual({
          result: {
            run: expect.any(String),
            result: "timed-out",
            summary: precheckTimedOutCopy(1_000, { kind: "waiting", why: held }),
            waitingFor: held,
            runsLeftThisRound: 3,
            note: expect.any(String),
          },
        });
        expect(Date.now() - startedAt).toBeLessThan(5_000);
        // Stopped before it ran anything; the nightly keeps its slot; the stopped run is not counted.
        expect(precheckIds()).toEqual([]);
        expect(engine.testRunsRunning()).toBe(1);
        expect(yield* CardPrechecks.countForRun("run-1")).toBe(0);
        // Too little of the turn left (less the margin, under the least a run needs): refused up front.
        expect(yield* precheck("run-1", 350)).toEqual({ refused: precheckNoTimeCopy(250, 300) });
        writeFileSync(join(gate, "m1"), "");
        expect((yield* Fiber.join(m1)).kind).toBe("passed");

        // A bug card's round: one run with the fix undone (fails), one with it (passes), one spare.
        const runOnce = (n: number, fail: boolean) =>
          Effect.gen(function* () {
            const f = yield* Effect.forkChild(precheck("run-1", null));
            yield* until(() => precheckIds().length === n && has(precheckIds()[n - 1]!, "go"), `pre-review run ${n}'s go`);
            const id = precheckIds()[n - 1]!;
            if (fail) writeFileSync(join(gate, `${id}.fail`), "");
            writeFileSync(join(gate, id), "");
            const out = yield* Fiber.join(f);
            if ("refused" in out) throw new Error(`refused: ${out.refused}`);
            return out.result;
          });
        expect(yield* runOnce(1, true)).toMatchObject({ result: "failed", runsLeftThisRound: 2 });
        expect(yield* runOnce(2, false)).toMatchObject({ result: "passed", runsLeftThisRound: 1 });
        expect(yield* runOnce(3, false)).toMatchObject({ result: "passed", runsLeftThisRound: 0 });
        expect(yield* precheck("run-1", null)).toEqual({ refused: precheckCapCopy(PRECHECK_BUG_RUNS_PER_ROUND) });
        expect(yield* CardPrechecks.countForRun("run-1")).toBe(3);

        // Follow-ups 2026-12-14: an error the change causes (here the suite exits at once with no
        // report, as when its app crashes at boot) repeats on every call. Errored runs do not use up
        // the round's runs, but a round gets at most PRECHECK_ERRORED_RUNS_PER_ROUND of them: an
        // agent can no longer call it again and again, each call taking a shared test slot.
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id), `'${process.execPath}' -e 'process.exit(3)'`);
        const errorOnce = Effect.gen(function* () {
          const out = yield* precheck("run-2", null);
          if ("refused" in out) throw new Error(`refused: ${out.refused}`);
          return out.result;
        });
        expect(yield* errorOnce).toMatchObject({ result: "error", runsLeftThisRound: 3 });
        expect(yield* errorOnce).toMatchObject({ result: "error", runsLeftThisRound: 3 });
        expect(yield* errorOnce).toMatchObject({ result: "error", runsLeftThisRound: 0 });
        expect(yield* precheck("run-2", null)).toEqual({ refused: precheckErroredCapCopy(PRECHECK_ERRORED_RUNS_PER_ROUND) });
        expect(yield* CardPrechecks.countForRun("run-2")).toBe(0);
        expect(yield* CardPrechecks.erroredForRun("run-2")).toBe(PRECHECK_ERRORED_RUNS_PER_ROUND);
      }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
    );
  },
);

gitTest(
  "harness 2026-12-16: board_run_e2e waits for a test slot at most its slot wait, says who holds it, and answers no-slot early (not counted)",
  { timeout: 60_000 },
  async () => {
    const root = runs.root("precheck-noslot-");
    const script = join(root, "fake-suite.cjs");
    writeFileSync(script, FAKE_SUITE);
    const log = join(root, "events.jsonl");
    writeFileSync(log, "");
    const gate = join(root, "gate");
    mkdirSync(gate);
    const has = (id: string, ev: string) =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .some((l) => {
          const e = JSON.parse(l) as Event;
          return e.id === id && e.ev === ev;
        });
    const until = (check: () => boolean, what: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 600; i++) {
          if (check()) return;
          yield* Effect.sleep(20);
        }
        return yield* Effect.die(new Error(`timed out waiting for ${what}`));
      });

    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
    const repo = join(proj, ".aftermath", "worktrees", "t");
    writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
    const command = `WHOLE=0 FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`;

    await runs.run(
      Effect.gen(function* () {
        const card = yield* Projects.insertOrGet({ name: "card", path: proj });
        mkdirSync(join(root, "main"));
        const nightly = yield* Projects.insertOrGet({ name: "nightly", path: join(root, "main") });
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id), command);
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, nightly.id), command);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, card.id), SUITE_UNSANDBOXED_ON);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, nightly.id), SUITE_UNSANDBOXED_ON);
        yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "1");
        yield* Cards.insert({
          id: "card-1",
          projectId: card.id,
          column: "in_progress",
          rank: "a0",
          title: "t",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          cardType: "bug",
        });
        yield* Worktrees.insert({
          id: "wt-1",
          projectId: card.id,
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
          yield* Layer.build(
            kanbanEngineLayer({
              dataDir: root,
              pipelineDefault: false,
              precheckTimes: { marginMs: 100, minRunMs: 300, slotWaitMs: 3_000, slotPollMs: 100, suiteStopMs: 500 },
            }).pipe(Layer.provide(services)),
          ),
          KanbanEngine,
        );

        // Main's batch holds the only test slot for a long time (AFT-521's night: an 84 min turn
        // left, and the tool sat silent until the turn's deadline). The turn here has no deadline
        // at all, so only the slot wait can answer.
        // Owner 2026-12-16: the server log (its stderr, kept in ~/Library/Logs/Aftermath) names every
        // slot grant, wait and release with its run and card.
        const serverLines: string[] = [];
        const stderr = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
          serverLines.push(args.map(String).join(" "));
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => stderr.mockRestore()));
        const mdir = join(root, "main-m1");
        mkdirSync(mdir);
        const m1 = yield* Effect.forkChild(engine.runMainSuite({ projectId: nightly.id, id: "m1", dir: mdir, onWaiting: () => Effect.void }));
        yield* until(() => has("m1", "go"), "the nightly's go");
        const startedAt = Date.now();
        let answered: { readonly refused: string } | { readonly result: PrecheckResult } | undefined;
        yield* Effect.forkChild(
          engine
            .runPrecheckFor({ runId: "run-1", cardId: "card-1", projectId: card.id, kind: "first", agentLabel: "Claude", turnLeftMs: null })
            .pipe(Effect.tap((out) => Effect.sync(() => (answered = out)))),
        );
        for (let i = 0; i < 400 && answered === undefined; i++) yield* Effect.sleep(20);
        if (answered === undefined) {
          // Let both suites end, so the failure is reported rather than hanging the test.
          writeFileSync(join(gate, "m1"), "");
          yield* Fiber.join(m1);
          const late = () =>
            readFileSync(log, "utf8")
              .split("\n")
              .filter((l) => l !== "")
              .map((l) => JSON.parse(l) as Event)
              .find((e) => e.id.startsWith("precheck-") && e.ev === "go")?.id;
          yield* until(() => late() !== undefined, "the late pre-review run's go");
          writeFileSync(join(gate, late()!), "");
          yield* until(() => answered !== undefined, "the late answer");
          return yield* Effect.die(new Error("board_run_e2e gave no answer within 8 s of a 3 s slot wait while main's run held the slot"));
        }
        const out = answered;
        if ("refused" in out) throw new Error(`refused: ${out.refused}`);
        expect(Date.now() - startedAt).toBeLessThan(7_000);
        expect(out.result.result).toBe("no-slot");
        // It names what holds the slot: main's run.
        expect(out.result.waitingFor).toMatch(/^every test slot \(1\) is held: main's whole-suite run m1 \(for \d+ min\)$/);
        expect(out.result.summary).toMatch(/^No test slot came free within 0 min/);
        expect(out.result.runsLeftThisRound).toBe(3);
        // Not counted against the round, and nothing ran; main keeps its slot.
        expect(yield* CardPrechecks.countForRun("run-1")).toBe(0);
        expect(yield* CardPrechecks.erroredForRun("run-1")).toBe(0);
        expect(engine.testRunsRunning()).toBe(1);
        // `board_slots` (owner 2026-12-16): the slot state on demand names main's run as the holder.
        expect(engine.slotState()).toMatchObject({
          limit: 1,
          holders: [{ kind: "main", id: "m1", label: expect.stringMatching(/^main's whole-suite run m1 \(for \d+ min\)$/) }],
          waiting: [],
          testRunsQueued: 0,
          wholeSuite: { holder: null, queued: 0 },
          dispatchHeld: false,
        });
        // The card's activity said who held the slot as soon as it had to wait.
        const lines = (yield* CardActivity.list("card-1", 50)).map((a) => a.text);
        expect(lines.some((l) => l.includes("board_run_e2e (asked by Claude) waits for a test slot") && l.includes("main's whole-suite run m1"))).toBe(true);
        writeFileSync(join(gate, "m1"), "");
        expect((yield* Fiber.join(m1)).kind).toBe("passed");
        expect(engine.testRunsRunning()).toBe(0);
        const slotLines = serverLines.filter((l) => l.includes("test slot:"));
        expect(slotLines.some((l) => l.includes("test slot: granted to main run m1; 1/1 held"))).toBe(true);
        expect(slotLines.some((l) => /test slot: precheck run precheck-\S+ \(card card-1\) waits: every test slot \(1\) is held: main's whole-suite run m1/.test(l))).toBe(true);
        expect(slotLines.some((l) => l.includes("test slot: released by main run m1; 0/1 held"))).toBe(true);

        // The card's Done item: a main batch that errors gives its slot back, and the pre-review
        // run waiting behind it then runs (no leak, no wait to the turn's end).
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, nightly.id), `ERR=1 ${command}`);
        const m2dir = join(root, "main-m2");
        mkdirSync(m2dir);
        const m2 = yield* Effect.forkChild(engine.runMainSuite({ projectId: nightly.id, id: "m2", dir: m2dir, onWaiting: () => Effect.void }));
        yield* until(() => has("m2", "go"), "the erroring batch's go");
        const behind = yield* Effect.forkChild(
          engine.runPrecheckFor({ runId: "run-1", cardId: "card-1", projectId: card.id, kind: "first", agentLabel: "Claude", turnLeftMs: null }),
        );
        yield* Effect.sleep(200);
        expect(engine.testRunsRunning()).toBe(1);
        writeFileSync(join(gate, "m2"), "");
        expect((yield* Fiber.join(m2)).kind).toBe("error");
        const precheckGo = () =>
          readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => JSON.parse(l) as Event)
            .filter((e) => e.id.startsWith("precheck-") && e.ev === "go")
            .map((e) => e.id);
        yield* until(() => precheckGo().length === 1, "the waiting pre-review run's go once the batch errored");
        writeFileSync(join(gate, precheckGo()[0]!), "");
        const ran = yield* Fiber.join(behind);
        if ("refused" in ran) throw new Error(`refused: ${ran.refused}`);
        expect(ran.result).toMatchObject({ result: "passed", passed: 1 });
        expect(engine.testRunsRunning()).toBe(0);

        // A run stopped at its turn's deadline while its suite runs says so (not "waiting for a slot").
        const stopped = yield* engine.runPrecheckFor({
          runId: "run-1",
          cardId: "card-1",
          projectId: card.id,
          kind: "first",
          agentLabel: "Claude",
          turnLeftMs: 1_100,
        });
        if ("refused" in stopped) throw new Error(`refused: ${stopped.refused}`);
        expect(stopped.result.result).toBe("timed-out");
        expect(stopped.result.summary).toContain("It got a test slot after 0 min and its suite had been running for 0 min.");
        expect(stopped.result.waitingFor).toBeUndefined();
        expect(engine.testRunsRunning()).toBe(0);
      }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
    );
  },
);

/**
 * Review of AFT-524: a pre-review run of a suite that hangs after its go (`HANG=1`: one test
 * passed and its report on disk; `HANG=2`: no report at all), on a free slot. `engine`: the
 * engine's options (its deadline cap, its suite budget); `check` reads the tool's answer.
 */
const hangingPrecheck = (p: {
  readonly prefix: string;
  readonly hang: "1" | "2";
  readonly engine: Partial<Parameters<typeof kanbanEngineLayer>[0]>;
  readonly turnLeftMs: number;
  readonly check: (
    out: { readonly refused: string } | { readonly result: PrecheckResult },
    ctx: { readonly repo: string; readonly log: string; readonly running: () => number },
  ) => void;
}) =>
  (async () => {
    const root = runs.root(p.prefix);
    const script = join(root, "fake-suite.cjs");
    writeFileSync(script, FAKE_SUITE);
    const log = join(root, "events.jsonl");
    writeFileSync(log, "");
    const gate = join(root, "gate");
    mkdirSync(gate);

    const proj = join(realpathSync(root), "proj");
    mkdirSync(proj);
    git(proj, "init", "-q", "-b", "main");
    writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
    git(proj, "add", ".");
    git(proj, "commit", "-q", "-m", "base");
    const baseSha = git(proj, "rev-parse", "HEAD");
    writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
    git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
    const repo = join(proj, ".aftermath", "worktrees", "t");
    writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");

    await runs.run(
      Effect.gen(function* () {
        const card = yield* Projects.insertOrGet({ name: "card", path: proj });
        yield* Settings.set(
          projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, card.id),
          `HANG=${p.hang} WHOLE=0 FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`,
        );
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, card.id), SUITE_UNSANDBOXED_ON);
        yield* Cards.insert({
          id: "card-1",
          projectId: card.id,
          column: "in_progress",
          rank: "a0",
          title: "t",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
          cardType: "bug",
        });
        yield* Worktrees.insert({
          id: "wt-1",
          projectId: card.id,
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
          yield* Layer.build(
            kanbanEngineLayer({ dataDir: root, pipelineDefault: false, ...p.engine }).pipe(Layer.provide(services)),
          ),
          KanbanEngine,
        );
        const out = yield* engine.runPrecheckFor({
          runId: "run-1",
          cardId: "card-1",
          projectId: card.id,
          kind: "first",
          agentLabel: "Claude",
          turnLeftMs: p.turnLeftMs,
        });
        p.check(out, { repo, log, running: () => engine.testRunsRunning() });
      }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
    );
  })();

gitTest(
  "review of AFT-524: a pre-review suite that hangs in a test stops itself before the turn's deadline and hands back what it ran",
  { timeout: 60_000 },
  () =>
    // A slot is free: the suite gets its go, passes one test, then hangs in the next. AFT-521's
    // four calls each ended at the turn's deadline with nothing to show: the board cut the suite
    // there and read nothing. Now its own budget ends first and its report so far is returned.
    hangingPrecheck({
      prefix: "precheck-hang-",
      hang: "1",
      // The turn leaves 20.1 s: the run's deadline is 20 s; its suite must stop itself 6 s before (the stop, its kill and the report read take the rest).
      // (AFT-629: it left 8.1 s, so 2 s for the fake suite to start, pass a test and hang: too short
      // under the whole server suite's load, where it only got as far as "planned"; the merge check failed on it.)
      engine: { precheckTimes: { marginMs: 100, minRunMs: 300, suiteStopMs: 6_000 } },
      turnLeftMs: 20_100,
      check: (out, { repo, log, running }) => {
        if ("refused" in out) throw new Error(`refused: ${out.refused}`);
        expect(readFileSync(log, "utf8")).toContain('"ev":"hanging"');
        expect(out.result).toMatchObject({ result: "incomplete", passed: 1, failed: 0 });
        expect(out.result.reportPath).toBe(join(repo, PRECHECK_REPORT_DIR, "report.json"));
        expect(existsSync(out.result.reportPath!)).toBe(true);
        expect(running()).toBe(0);
      },
    }),
);

gitTest(
  "review of AFT-524 (cutAtDeadline): a suite stopped on its own shorter budget is its own error, not the turn's deadline stop",
  { timeout: 60_000 },
  () =>
    // The suite's own budget (5 s) is far shorter than the cap (the run's 20 s deadline less 6 s:
    // 14 s): it stops on that budget with no report. (AFT-594/AFT-629: the budget was 0.5 s, too
    // short under the whole server suite's load for the fake suite to start and reach its hang.) It used to read as "did not end within the
    // 0 min this turn had left … running" (not counted), though the turn had most of its time left.
    hangingPrecheck({
      prefix: "precheck-own-budget-",
      hang: "2",
      engine: { suiteTimeoutMs: 5_000, precheckTimes: { marginMs: 100, minRunMs: 300, suiteStopMs: 6_000 } },
      turnLeftMs: 20_100,
      check: (out, { log, running }) => {
        if ("refused" in out) throw new Error(`refused: ${out.refused}`);
        expect(readFileSync(log, "utf8")).toContain('"ev":"hanging"');
        expect(out.result.result).toBe("error");
        expect(out.result.summary).not.toContain("this turn had left");
        expect(running()).toBe(0);
      },
    }),
);
