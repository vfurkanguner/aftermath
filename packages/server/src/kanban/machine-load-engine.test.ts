import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_E2E_COMMAND_KEY_PREFIX, BOARD_MAX_TEST_RUNS_KEY, BOARD_SUITE_UNSANDBOXED_KEY_PREFIX } from "@aftermath/contracts";
import { Context, Effect, Fiber, Layer, Option } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { gitTest } from "../test-support/git-test.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { type MachineLoad, type MachinePressure, machinePressure } from "./machine-load.js";

/*
 * AFT-632 (2026-12-19: 5 suites on a swapping 24 GB Mac, some hung). Through the real engine and
 * suite runner with a fake suite: the limit unset, the machine's own default applies; while the
 * machine is under memory pressure a second suite waits though the limit has room, and `board_slots`
 * says why; once the pressure clears it goes without any other event.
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
const when = (cond, then) => { const t = setInterval(() => { if (cond()) { clearInterval(t); then(); } }, 20); };
when(() => fs.existsSync(go), () => {
  log({ ev: "go" });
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

const GB = 1024 ** 3;
const SWAPPING = machinePressure({
  memoryPressureLevel: 2,
  swapOutBytesPerSec: 30 * 1024 ** 2,
  swapUsedBytes: 16.7 * GB,
  swapTotalBytes: 17.4 * GB,
  load1: 34,
  cpus: 10,
});

gitTest("AFT-632: a second suite waits while the machine is under memory pressure, and goes once it clears", { timeout: 60_000 }, async () => {
  const root = runs.root("machine-load-");
  const script = join(root, "fake-suite.cjs");
  writeFileSync(script, FAKE_SUITE);
  const log = join(root, "events.jsonl");
  writeFileSync(log, "");
  const gate = join(root, "gate");
  mkdirSync(gate);
  const went = (id: string) =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .some((l) => {
        const e = JSON.parse(l) as { id: string; ev: string };
        return e.id === id && e.ev === "go";
      });
  const until = (check: () => boolean, what: string) =>
    Effect.gen(function* () {
      for (let i = 0; i < 600; i++) {
        if (check()) return;
        yield* Effect.sleep(20);
      }
      return yield* Effect.die(new Error(`timed out waiting for ${what}`));
    });

  // The machine: under pressure until the test says otherwise.
  let pressure: MachinePressure | null = SWAPPING;
  const listeners = new Set<() => void>();
  const load: MachineLoad = {
    pressure: () => pressure,
    onChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const command = `FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`;

  await runs.run(
    Effect.gen(function* () {
      const projects: Array<{ readonly id: string }> = [];
      for (const name of ["a", "b"]) {
        mkdirSync(join(root, name));
        const p = yield* Projects.insertOrGet({ name, path: join(root, name) });
        yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, p.id), command);
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, p.id), SUITE_UNSANDBOXED_ON);
        projects.push(p);
      }
      const engine = Context.get(
        yield* Layer.build(
          kanbanEngineLayer({ dataDir: root, pipelineDefault: false, machine: { testRunsDefault: 4, load } }).pipe(Layer.provide(services)),
        ),
        KanbanEngine,
      );
      // The owner set none: the machine's own default.
      expect(engine.maxTestRuns()).toBe(4);
      const suite = (i: number, id: string) =>
        Effect.gen(function* () {
          const dir = join(root, `run-${id}`);
          mkdirSync(dir);
          return yield* Effect.forkChild(engine.runMainSuite({ projectId: projects[i]!.id, id, dir, onWaiting: () => Effect.void }));
        });

      // Grant: the first suite goes, though the machine is swapping.
      const m1 = yield* suite(0, "m1");
      yield* until(() => went("m1"), "the first suite's go");
      // Hold: 1 of 4 held, the second waits, and the board says why.
      const m2 = yield* suite(1, "m2");
      yield* until(() => engine.slotState().waiting.length === 1, "the second suite waiting");
      yield* Effect.sleep(300);
      expect(went("m2")).toBe(false);
      expect(engine.slotState()).toMatchObject({
        limit: 4,
        machineDefault: 4,
        heldByMachine: "memory pressure (swap 16.7 of 17.4 GB used)",
      });
      expect(engine.machineLoadOf()).toBe("memory pressure (swap 16.7 of 17.4 GB used)");

      // The pressure clears: the waiting suite goes on the machine's own signal.
      pressure = null;
      for (const fn of listeners) fn();
      yield* until(() => went("m2"), "the second suite's go once the pressure cleared");
      expect(engine.slotState().heldByMachine).toBeNull();
      expect(engine.testRunsRunning()).toBe(2);

      // Release: both end, no slot stays held.
      writeFileSync(join(gate, "m1"), "");
      writeFileSync(join(gate, "m2"), "");
      expect((yield* Fiber.join(m1)).kind).toBe("passed");
      expect((yield* Fiber.join(m2)).kind).toBe("passed");
      yield* until(() => engine.testRunsRunning() === 0, "both slots released");

      // The owner's "Test runs at once" overrides the machine's default; a reset brings it back.
      yield* engine.setMaxTestRuns(5);
      expect(engine.maxTestRuns()).toBe(5);
      expect(Option.getOrNull(yield* Settings.get(BOARD_MAX_TEST_RUNS_KEY))).toBe("5");
      expect(yield* engine.resetMaxTestRuns).toBe(4);
      expect(engine.maxTestRuns()).toBe(4);
      expect(engine.machineTestRuns()).toBe(4);
      expect(Option.getOrNull(yield* Settings.get(BOARD_MAX_TEST_RUNS_KEY))).toBeNull();
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});
