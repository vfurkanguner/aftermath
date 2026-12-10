import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_E2E_COMMAND_KEY_PREFIX, BOARD_MAX_TEST_RUNS_KEY, BOARD_SUITE_UNSANDBOXED_KEY_PREFIX } from "@aftermath/contracts";
import { Context, Effect, Fiber, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { projectKey, SUITE_UNSANDBOXED_ON } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";

/*
 * Follow-ups G (review of "Board tests: at most one whole-suite e2e run at a time"): the engine's
 * own slot path, not a copy of it. Fake suites (no Electron) run through `runMainSuite` and the real
 * suite runner on the board's test slots and whole-suite slot: `requestSuiteSlot` gives a waiting
 * whole-suite run's test slot back, the slot's release grants it to the next in line
 * (`grantWholeSuite`), and a stopped waiting run leaves the line.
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

/** Plans a whole-suite run when `WHOLE=1`, else an affected one; logs its go; ends on its gate file. */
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
log({ ev: "planned" });
const when = (cond, then) => { const t = setInterval(() => { if (cond()) { clearInterval(t); then(); } }, 20); };
when(() => fs.existsSync(go), () => {
  const g = JSON.parse(fs.readFileSync(go, "utf8"));
  log({ ev: "go", slot: g.slot, workers: g.workers });
  when(() => fs.existsSync(path.join(process.env.FAKE_GATE, id)), () => {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 1, results: [{ titlePath: ["e2e/x.spec.ts", "x works"], status: "passed" }],
        summary: { selected: 1, passed: 1, failed: 0 } },
    }));
    process.exit(0);
  });
});
`;

type Event = { id: string; ev: string; slot?: string; workers?: number };

test("the engine's whole-suite slot: a waiter gives its test slot back, the release grants the next, a stopped waiter leaves the line", { timeout: 60_000 }, async () => {
  const root = runs.root("whole-suite-engine-");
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
  const goOf = (id: string) => events().find((e) => e.id === id && e.ev === "go");
  const until = (check: () => boolean, what: string) =>
    Effect.gen(function* () {
      for (let i = 0; i < 600; i++) {
        if (check()) return;
        yield* Effect.sleep(20);
      }
      return yield* Effect.die(new Error(`timed out waiting for ${what}`));
    });

  await runs.run(
    Effect.gen(function* () {
      // Project W runs whole-suite plans, project A affected ones; two test slots in all.
      const projects: Record<"W" | "A", string> = { W: "", A: "" };
      for (const [name, whole] of [["W", "1"], ["A", "0"]] as const) {
        mkdirSync(join(root, name));
        const project = yield* Projects.insertOrGet({ name, path: join(root, name) });
        projects[name] = project.id;
        yield* Settings.set(
          projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id),
          `WHOLE=${whole} FAKE_LOG='${log}' FAKE_GATE='${gate}' '${process.execPath}' '${script}'`,
        );
        yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, project.id), SUITE_UNSANDBOXED_ON);
      }
      yield* Settings.set(BOARD_MAX_TEST_RUNS_KEY, "2");
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      const start = (name: "W" | "A", id: string) => {
        const dir = join(root, `wt-${id}`);
        mkdirSync(dir);
        return Effect.forkChild(engine.runMainSuite({ projectId: projects[name], id, dir, onWaiting: () => Effect.void }));
      };

      // w1 takes the whole-suite slot.
      const w1 = yield* start("W", "w1");
      yield* until(() => has("w1", "go"), "w1's go");
      expect(goOf("w1")?.slot).toBe("whole-suite");
      expect(engine.wholeSuiteRunning()).toBe(1);
      expect(engine.testRunsRunning()).toBe(1);

      // w2 plans a whole suite too: it waits in line and gives its test slot back.
      const w2 = yield* start("W", "w2");
      yield* until(() => has("w2", "planned"), "w2's plan");
      yield* until(() => engine.testRunsRunning() === 1, "w2 giving its test slot back");
      expect(has("w2", "go")).toBe(false);

      // An affected run takes the test slot w2 gave back, and goes at once beside w1 (capped).
      const a1 = yield* start("A", "a1");
      yield* until(() => has("a1", "go"), "a1's go");
      expect(goOf("a1")?.slot).toBe("test");
      expect(engine.testRunsRunning()).toBe(2);
      expect(has("w2", "go")).toBe(false);

      // w1 ends: the slot goes to w2 (the test slot w1 frees), before anything else.
      writeFileSync(join(gate, "w1"), "");
      expect((yield* Fiber.join(w1)).kind).toBe("passed");
      yield* until(() => has("w2", "go"), "w2's go once w1 ends");
      expect(goOf("w2")?.slot).toBe("whole-suite");
      expect(engine.wholeSuiteRunning()).toBe(1);

      // a1 ends; w3 claims its slot and waits behind w2, then is stopped while it waits.
      writeFileSync(join(gate, "a1"), "");
      expect((yield* Fiber.join(a1)).kind).toBe("passed");
      const w3 = yield* start("W", "w3");
      yield* until(() => has("w3", "planned"), "w3's plan");
      yield* until(() => engine.testRunsRunning() === 1, "w3 giving its test slot back");
      yield* Fiber.interrupt(w3);

      // w2 ends: the stopped w3 is not granted; the slot is free and the next run takes it at once.
      writeFileSync(join(gate, "w2"), "");
      expect((yield* Fiber.join(w2)).kind).toBe("passed");
      expect(engine.wholeSuiteRunning()).toBe(0);
      expect(engine.testRunsRunning()).toBe(0);
      const w4 = yield* start("W", "w4");
      yield* until(() => has("w4", "go"), "w4's go");
      expect(goOf("w4")?.slot).toBe("whole-suite");
      expect(has("w3", "go")).toBe(false);
      writeFileSync(join(gate, "w4"), "");
      expect((yield* Fiber.join(w4)).kind).toBe("passed");
      expect(engine.wholeSuiteRunning()).toBe(0);
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});
