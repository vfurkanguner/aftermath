import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_MAX_TEST_RUNS_KEY,
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  type TestFailure,
} from "@aftermath/contracts";
import { Context, Effect, Fiber, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { mainSuiteResultOf } from "../scheduled/main-e2e.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer, MAIN_PROBE_REPORT_PREFIX, MAIN_REPORT_PREFIX, MAIN_SUITE_SANDBOXED_COPY } from "./engine.js";
import { failingSpecs, mainRedDescription, mainRedTitle } from "./main-red.js";

/*
 * The nightly on main (2026-12-10): `KanbanEngine.runMainSuite` runs the project's suite through the
 * real suite runner, on the same test slots and whole-suite slot as card runs, and tells it
 * `E2E_NIGHTLY=1`. A fake suite (no Electron) writes its plan, waits for the board's go and a gate
 * file, then writes its report.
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

const FAKE_SUITE = `${runs.guard()}
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const id = path.basename(out);
const log = (ev) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ id, ...ev }) + "\\n");
log({ ev: "start", nightly: process.env.E2E_NIGHTLY ?? null });
const plan = process.env.E2E_PLAN_FILE;
const go = process.env.E2E_GO_FILE;
if (plan) {
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan + ".tmp", JSON.stringify({ wholeSuite: true, tests: 1, suiteTests: 1, reserveMs: 0 }));
  fs.renameSync(plan + ".tmp", plan);
}
const when = (cond, then) => { const t = setInterval(() => { if (cond()) { clearInterval(t); then(); } }, 20); };
when(() => !plan || fs.existsSync(go), () => {
  log({ ev: "go", slot: go ? JSON.parse(fs.readFileSync(go, "utf8")).slot : null });
  when(() => fs.existsSync(path.join(process.env.FAKE_GATE, id)), () => {
    const fail = fs.existsSync(path.join(process.env.FAKE_GATE, id + ".fail"));
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 1,
        results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: fail ? "failed" : "passed",
          ...(fail ? { attempts: [{ error: { message: "boom" } }] } : {}) }],
        summary: { selected: 1, passed: fail ? 0 : 1, failed: fail ? 1 : 0 } },
    }));
    log({ ev: "end" });
    process.exit(fail ? 1 : 0);
  });
});
`;

type Event = { id: string; ev: string; nightly?: string | null; slot?: string | null };

test("the nightly's suites hold test slots like card runs: with one slot the second waits; E2E_NIGHTLY is set", { timeout: 30_000 }, async () => {
  const root = runs.root("main-suite-");
  const script = join(root, "fake-suite.cjs");
  writeFileSync(script, FAKE_SUITE);
  const log = join(root, "events.jsonl");
  writeFileSync(log, "");
  const gate = join(root, "gate");
  mkdirSync(gate);
  mkdirSync(join(root, "proj"));
  const events = (): Event[] =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Event);
  const until = (check: () => boolean, what: string) =>
    Effect.gen(function* () {
      for (let i = 0; i < 400; i++) {
        if (check()) return;
        yield* Effect.sleep(20);
      }
      return yield* Effect.die(new Error(`timed out waiting for ${what}`));
    });

  await runs.run(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(root, "proj") });
      yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "1");
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), `FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`);
      // Built in this test's scope: the engine (and the fibers it forks) lives until the test ends.
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );

      // Sandboxed suite setting (the default): the nightly refuses to run, no slot taken.
      const dirA = join(root, "a");
      mkdirSync(dirA);
      const refused = yield* engine.runMainSuite({ projectId: project.id, id: "refused", dir: dirA, onWaiting: () => Effect.void });
      expect(refused).toEqual({ kind: "error", message: MAIN_SUITE_SANDBOXED_COPY });
      expect(engine.testRunsRunning()).toBe(0);

      yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, project.id), SUITE_UNSANDBOXED_ON);
      const dirB = join(root, "b");
      mkdirSync(dirB);
      const waits: Array<{ id: string; waiting: boolean }> = [];
      const one = yield* Effect.forkChild(
        engine.runMainSuite({ projectId: project.id, id: "one", dir: dirA, onWaiting: (w) => Effect.sync(() => waits.push({ id: "one", waiting: w })) }),
      );
      yield* until(() => events().some((e) => e.id === "one" && e.ev === "go"), "the first suite's go");
      expect(engine.testRunsRunning()).toBe(1);
      expect(engine.wholeSuiteRunning()).toBe(1);
      const two = yield* Effect.forkChild(
        engine.runMainSuite({ projectId: project.id, id: "two", dir: dirB, onWaiting: (w) => Effect.sync(() => waits.push({ id: "two", waiting: w })) }),
      );
      yield* until(() => waits.some((w) => w.id === "two" && w.waiting), "the second waiting for a slot");
      // The second has not started: one test slot, and the first holds it.
      expect(events().some((e) => e.id === "two")).toBe(false);

      writeFileSync(join(gate, "one"), "");
      const first = yield* Fiber.join(one);
      expect(first.kind).toBe("passed");
      yield* until(() => events().some((e) => e.id === "two" && e.ev === "go"), "the second suite's go");
      expect(waits).toEqual([
        { id: "two", waiting: true },
        { id: "two", waiting: false },
      ]);
      writeFileSync(join(gate, "two"), "");
      writeFileSync(join(gate, "two.fail"), "");
      const second = mainSuiteResultOf(yield* Fiber.join(two));
      expect(second).toMatchObject({ kind: "failed", failuresOmitted: 0 });
      if (second.kind === "failed") {
        expect(second.failures.map((f) => f.name)).toEqual(["e2e/x.spec.ts › x works"]);
        expect(second.reportPath).toContain(`${MAIN_REPORT_PREFIX}two`);
      }
      expect(engine.testRunsRunning()).toBe(0);
      expect(engine.wholeSuiteRunning()).toBe(0);

      const starts = events().filter((e) => e.ev === "start");
      expect(starts.map((e) => e.nightly)).toEqual(["1", "1"]);
      expect(events().filter((e) => e.ev === "go").map((e) => e.slot)).toEqual(["whole-suite", "whole-suite"]);
      expect(existsSync(join(root, "test-reports", `${MAIN_REPORT_PREFIX}two`))).toBe(true);
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});

// Review 2026-12-14: a long bisection (7+ probes) evicted the batch's own whole-suite report, which
// the "main is red" card links to: probe reports are kept apart and pruned on their own.
test("a bisection's probe reports never evict the whole-suite reports on main", { timeout: 60_000 }, async () => {
  const root = runs.root("main-probe-");
  const script = join(root, "fake-suite.cjs");
  writeFileSync(script, FAKE_SUITE);
  const log = join(root, "events.jsonl");
  writeFileSync(log, "");
  const gate = join(root, "gate");
  mkdirSync(gate);
  mkdirSync(join(root, "proj"));
  const ids = Array.from({ length: 8 }, (_, i) => `batch-bisect-${i + 1}`);
  for (const id of ids) writeFileSync(join(gate, id), "");
  // The batch's whole-suite report, written before its probes (older).
  const reports = join(root, "test-reports");
  const batchReport = join(reports, `${MAIN_REPORT_PREFIX}batch`);
  mkdirSync(batchReport, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(batchReport, old, old);

  await runs.run(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(root, "proj") });
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), `FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`);
      yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, project.id), SUITE_UNSANDBOXED_ON);
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      for (const id of ids) {
        const dir = join(root, id);
        mkdirSync(dir);
        const outcome = yield* engine.runMainSuite({
          projectId: project.id,
          id,
          dir,
          onWaiting: () => Effect.void,
          probe: { base: "0".repeat(40), specs: ["e2e/x.spec.ts"] },
        });
        expect(outcome.kind).toBe("passed");
      }
      expect(existsSync(batchReport)).toBe(true);
      const names = readdirSync(reports);
      expect(names.filter((n) => n.startsWith(MAIN_REPORT_PREFIX))).toEqual([`${MAIN_REPORT_PREFIX}batch`]);
      expect(names.filter((n) => n.startsWith(MAIN_PROBE_REPORT_PREFIX))).toHaveLength(ids.length);
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});

test("the red card's title names the failing specs; its description has the sha, the report and the merges", () => {
  const failures: TestFailure[] = [
    { name: "e2e/a.spec.ts › one", message: "first line\nsecond" },
    { name: "e2e/a.spec.ts › two", message: "x" },
    { name: "e2e/b.spec.ts › three", message: "y" },
  ];
  expect(failingSpecs(failures)).toEqual(["e2e/a.spec.ts", "e2e/b.spec.ts"]);
  expect(mainRedTitle(failures)).toBe("main is red: e2e/a.spec.ts, e2e/b.spec.ts");
  expect(mainRedTitle([])).toBe("main is red: the e2e suite");
  const text = mainRedDescription({
    sha: "f".repeat(40),
    branch: "main",
    lastGreen: "e".repeat(40),
    merges: [],
    failures,
    failuresOmitted: 0,
    reportPath: "/r/report.html",
    at: "2026-12-10T00:30:00.000Z",
  });
  expect(text).toContain(`on main at ${"f".repeat(40)}`);
  expect(text).toContain("- e2e/a.spec.ts › one · first line");
  expect(text).not.toContain("second");
  expect(text).toContain(`since the last green run at ${"e".repeat(10)}`);
  expect(text).toContain("None: main moved by commits that are not merges.");
  expect(text).toContain("Report: file:///r/report.html");
});
