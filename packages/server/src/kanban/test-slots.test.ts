import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_TEST_RUNS_DEFAULT, parseMaxTestRuns, waitingForTestSlotCopy } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { runSuite, type SuiteOutcome } from "./test-run.js";
import {
  appKeyOf,
  ExclusiveKeys,
  promotable,
  refreshedAppKey,
  suiteTimeoutFor,
  suiteTimeoutOf,
  suiteWorkersFor,
  TestSlots,
  testClaimable,
  testWaitingFor,
  turnTakesSlotNow,
} from "./test-slots.js";

/*
 * Owner rule (2026-12-07): at most 3 e2e runs at once, across projects; a suite takes no agent
 * slot. The runs go through the real suite runner (`runSuite`) with a fake suite that sleeps, takes
 * its own temp data dir and a free port, and says so in its report: three overlap without sharing
 * either, and a fourth waits for a slot.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/**
 * A fake e2e CLI (`<suite> --output <dir>`): notes when it starts, takes its own data dir under the
 * temp dir and a free port (listen on 0), sleeps `SLEEP_MS`, notes when it ends, and writes a
 * passing `report-1` whose test title carries its data dir and port.
 */
const FAKE_SUITE = `
const { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const log = process.env.FAKE_LOG;
const id = process.env.FAKE_ID;
appendFileSync(log, JSON.stringify({ id, at: Date.now(), ev: "start" }) + "\\n");
const dataDir = mkdtempSync(join(tmpdir(), "fake-e2e-data-"));
const server = createServer().listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  setTimeout(() => {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "report.json"), JSON.stringify({
      schemaVersion: "report-1",
      run: { durationMs: 1, results: [{ titlePath: [id + " " + dataDir + " " + port], status: "passed" }],
        summary: { selected: 1, passed: 1, failed: 0 } },
    }));
    appendFileSync(log, JSON.stringify({ id, at: Date.now(), ev: "end", dataDir, port }) + "\\n");
    server.close();
  }, Number(process.env.SLEEP_MS));
});
`;
const SLEEP_MS = 1_200;

/** One card's suite in its own worktree, through the real runner. */
const fakeRun = (root: string, id: string, log: string): Promise<SuiteOutcome> => {
  const worktree = join(root, id);
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "fake-suite.cjs");
  return Effect.runPromise(
    runSuite({
      cwd: worktree,
      command: `FAKE_LOG='${log}' FAKE_ID=${id} SLEEP_MS=${SLEEP_MS} '${process.execPath}' '${script}'`,
      outputRel: `.aftermath/e2e/${id}`,
      reportDir: join(root, "kept", id),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
    }),
  );
};

type Event = { id: string; at: number; ev: "start" | "end"; dataDir?: string; port?: number };
const eventsOf = (log: string): Event[] =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Event);

/**
 * The engine's rule in small: a request starts when it can take a test slot; an ended run gives
 * its slot back and the earliest waiting request starts (`promoteQueue`).
 */
const schedule = (slots: TestSlots<string>, ids: ReadonlyArray<string>, start: (id: string) => Promise<SuiteOutcome>) => {
  const waiting = [...ids];
  const outcomes = new Map<string, SuiteOutcome>();
  return new Promise<Map<string, SuiteOutcome>>((done) => {
    const promote = () => {
      while (waiting.length > 0 && testClaimable({ testSlotFree: slots.free(), agentSlotFree: false, wantsTurn: false })) {
        const id = waiting.shift() as string;
        slots.take(id);
        void start(id).then((outcome) => {
          outcomes.set(id, outcome);
          slots.release(id);
          if (outcomes.size === ids.length) done(outcomes);
          else promote();
        });
      }
    };
    promote();
  });
};

test("the limit is 3 by default (at least 1); the waiting copy says how many run", () => {
  expect(MAX_TEST_RUNS_DEFAULT).toBe(3);
  expect(parseMaxTestRuns(null)).toBe(3);
  expect(parseMaxTestRuns("5")).toBe(5);
  expect(parseMaxTestRuns("0")).toBe(3);
  expect(parseMaxTestRuns("x")).toBe(3);
  expect(waitingForTestSlotCopy(2)).toBe("Waiting for a test slot (2 running)");
});

test("test slots: a fourth waits; a release lets it in; a lower limit stops no holder", () => {
  const slots = new TestSlots<string>(3);
  expect(["a", "b", "c"].map((r) => slots.take(r))).toEqual([true, true, true]);
  expect(slots.take("d")).toBe(false);
  expect(slots.take("a")).toBe(true);
  slots.release("b");
  expect(slots.take("d")).toBe(true);
  slots.setLimit(1);
  expect(slots.size).toBe(3);
  expect(slots.free()).toBe(false);
});

test("a suite needs a test slot, not an agent slot; a known test-writing turn needs both", () => {
  expect(testClaimable({ testSlotFree: true, agentSlotFree: false, wantsTurn: false })).toBe(true);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: false, wantsTurn: true })).toBe(false);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: true })).toBe(true);
  expect(testClaimable({ testSlotFree: false, agentSlotFree: true, wantsTurn: false })).toBe(false);
});

test("three suites overlap without sharing a data dir or a port, and a fourth waits for a slot", { timeout: 30_000 }, async () => {
  const root = tempDir("test-slots-");
  writeFileSync(join(root, "fake-suite.cjs"), FAKE_SUITE);
  const log = join(root, "events.jsonl");
  writeFileSync(log, "");
  const slots = new TestSlots<string>(MAX_TEST_RUNS_DEFAULT);
  const outcomes = await schedule(slots, ["one", "two", "three", "four"], (id) => fakeRun(root, id, log));

  for (const outcome of outcomes.values()) expect(outcome.kind).toBe("passed");
  const events = eventsOf(log);
  const at = (id: string, ev: Event["ev"]) => events.find((e) => e.id === id && e.ev === ev)?.at ?? Number.NaN;
  // The first three all started before any of them ended: they ran at the same time.
  const firstEnd = Math.min(...["one", "two", "three"].map((id) => at(id, "end")));
  for (const id of ["one", "two", "three"]) expect(at(id, "start")).toBeLessThan(firstEnd);
  // The fourth started only once one of them had ended.
  expect(at("four", "start")).toBeGreaterThanOrEqual(firstEnd);
  // Never more than three at once.
  let live = 0;
  let most = 0;
  for (const e of [...events].sort((a, b) => a.at - b.at || (a.ev === "end" ? -1 : 1))) {
    live += e.ev === "start" ? 1 : -1;
    most = Math.max(most, live);
  }
  expect(most).toBe(3);
  // Each run had its own data dir and port, and its own output and kept report.
  const ends = events.filter((e) => e.ev === "end");
  expect(new Set(ends.map((e) => e.dataDir)).size).toBe(4);
  // (The fourth may get a port one of them freed: only those alive together must differ.)
  expect(new Set(ends.filter((e) => e.id !== "four").map((e) => e.port)).size).toBe(3);
  const kept = [...outcomes.values()].map((o) => (o.kind === "error" ? null : o.report.reportPath));
  expect(new Set(kept).size).toBe(4);
  for (const e of ends) rmSync(e.dataDir as string, { recursive: true, force: true });
});

test("runs of one App URL go one at a time; another project's run (or one with no app) does not wait", async () => {
  // Review finding 1: a project whose settings start its app at one App URL serves one card there.
  const slots = new TestSlots<string>(3);
  const keys = new ExclusiveKeys<string>();
  const apps: Record<string, { url: string } | null> = {
    a1: { url: "http://127.0.0.1:3000" },
    a2: { url: "http://127.0.0.1:3000" },
    b1: { url: "http://127.0.0.1:4000" },
    c1: null,
  };
  const spans = new Map<string, { start: number; end: number }>();
  const waiting = ["a1", "a2", "b1", "c1"];
  await new Promise<void>((done) => {
    const promote = () => {
      for (const id of [...waiting]) {
        const key = appKeyOf(apps[id] ?? null);
        const keyHeld = key !== null && keys.heldByOther(key, id);
        if (!testClaimable({ testSlotFree: slots.free(), agentSlotFree: true, wantsTurn: false, keyHeld })) continue;
        waiting.splice(waiting.indexOf(id), 1);
        slots.take(id);
        if (key !== null) expect(keys.take(key, id)).toBe(true);
        const start = Date.now();
        setTimeout(() => {
          spans.set(id, { start, end: Date.now() });
          slots.release(id);
          keys.release(id);
          if (spans.size === 4) done();
          else promote();
        }, 150);
      }
    };
    promote();
  });
  const span = (id: string) => spans.get(id) as { start: number; end: number };
  // a2 waited for a1 (same App URL)…
  expect(span("a2").start).toBeGreaterThanOrEqual(span("a1").end);
  // …while b1 (another URL) and c1 (no app) ran beside a1.
  expect(span("b1").start).toBeLessThan(span("a1").end);
  expect(span("c1").start).toBeLessThan(span("a1").end);
});

test("exclusive keys: held by one run at a time, given back with every key the run held", () => {
  const keys = new ExclusiveKeys<string>();
  expect(appKeyOf(null)).toBeNull();
  const key = appKeyOf({ url: "http://localhost:3000" }) as string;
  expect(keys.take(key, "a")).toBe(true);
  expect(keys.take(key, "a")).toBe(true);
  expect(keys.take(key, "b")).toBe(false);
  expect(keys.heldByOther(key, "b")).toBe(true);
  expect(keys.heldByOther(key, "a")).toBe(false);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: false, keyHeld: true })).toBe(false);
  keys.release("a");
  expect(keys.take(key, "b")).toBe(true);
});

test("why a test run waits: the slot, then its App URL, then its account, then an agent slot for its turn", () => {
  const free = { testSlotFree: true, keyHeld: false, accountLimited: false, wantsTurn: false, agentSlotFree: true };
  expect(testWaitingFor(free)).toBeNull();
  expect(testWaitingFor({ ...free, testSlotFree: false, keyHeld: true })).toBe("test-run");
  expect(testWaitingFor({ ...free, keyHeld: true, accountLimited: true })).toBe("app-url");
  expect(testWaitingFor({ ...free, accountLimited: true })).toBe("rate-limit");
  // A suite-only run never waits for an agent slot; a test-writing run says it does.
  expect(testWaitingFor({ ...free, agentSlotFree: false })).toBeNull();
  expect(testWaitingFor({ ...free, wantsTurn: true, agentSlotFree: false })).toBe("agent-slot");
  expect(testWaitingFor({ ...free, wantsTurn: true })).toBeNull();
});

test("a test-writing run with every agent slot taken goes back to waiting and is not re-claimed until one frees", () => {
  // Claimed slotless while the agent slots are full (a suite-only run would just go on)…
  expect(testClaimable({ testSlotFree: true, agentSlotFree: false, wantsTurn: false })).toBe(true);
  // …its set-up says it needs its turn: no slot now, so it waits…
  expect(turnTakesSlotNow({ agentSlotFree: false })).toBe(false);
  // …and is not claimed again (no set-up loop) until an agent slot frees.
  expect(testClaimable({ testSlotFree: true, agentSlotFree: false, wantsTurn: true })).toBe(false);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: true })).toBe(true);
  expect(turnTakesSlotNow({ agentSlotFree: true })).toBe(true);
});

test("a suite sharing the machine gets its timeout scaled by its share of the workers", () => {
  // Review 5, finding 1: 1 worker of 4 runs ~4× longer; a lone run keeps the owner's timeout.
  const base = 40 * 60_000;
  expect(suiteWorkersFor(1)).toBe(4);
  expect(suiteWorkersFor(2)).toBe(2);
  expect(suiteWorkersFor(3)).toBe(1);
  expect(suiteTimeoutFor(base, 1)).toBe(base);
  expect(suiteTimeoutFor(base, 2)).toBe(base * 2);
  expect(suiteTimeoutFor(base, 3)).toBe(base * 4);
});

test("only a suite told its share gets the scaled timeout; a sandboxed one keeps the owner's", () => {
  // Follow-ups B, finding 1: a sandboxed suite never gets E2E_PARALLEL_RUNS, keeps every worker,
  // and so must not hold its slot 4x longer when it hangs beside two others.
  const base = 15 * 60_000;
  expect(suiteTimeoutOf(base, 3, true)).toBe(base * 4);
  expect(suiteTimeoutOf(base, 3, false)).toBe(base);
  expect(suiteTimeoutOf(base, 1, true)).toBe(base);
});

test("with every agent slot taken, a test run waiting for its turn's agent slot is nothing to promote", () => {
  // Follow-ups B: such a run is not claimable (`testClaimable`), so it must not cost every
  // promotion a DB read.
  expect(promotable({ phase: "queued", kind: "test", wantsTurn: true }, true)).toBe(false);
  expect(testClaimable({ testSlotFree: true, agentSlotFree: false, wantsTurn: true })).toBe(false);
  expect(promotable({ phase: "queued", kind: "test" }, true)).toBe(true);
  expect(promotable({ phase: "queued", kind: "test", wantsTurn: false }, true)).toBe(true);
  expect(promotable({ phase: "queued", kind: "agent" }, true)).toBe(false);
  // A free agent slot: any queued run, a waiting test-writing run included.
  expect(promotable({ phase: "queued", kind: "test", wantsTurn: true }, false)).toBe(true);
  expect(promotable({ phase: "queued", kind: "agent" }, false)).toBe(true);
  expect(promotable({ phase: "running", kind: "test" }, false)).toBe(false);
});

test("a queued test run waits on the App URL the settings name now, not its earlier claim's", () => {
  // Follow-ups B: B was requeued behind A's App URL; the owner clears the App settings. B starts
  // no app now, so nothing holds it.
  const keys = new ExclusiveKeys<string>();
  const old = appKeyOf({ url: "http://127.0.0.1:5173" });
  expect(keys.take(old as string, "A")).toBe(true);
  const cleared = refreshedAppKey(old, null);
  expect(cleared).toBeNull();
  expect(testClaimable({ testSlotFree: true, agentSlotFree: true, wantsTurn: false, keyHeld: cleared !== null && cleared !== undefined && keys.heldByOther(cleared, "B") })).toBe(true);
  // A new URL: B waits on that one (free), not A's.
  const moved = refreshedAppKey(old, { url: "http://127.0.0.1:5174" });
  expect(moved).toBe("app:http://127.0.0.1:5174");
  expect(keys.heldByOther(moved as string, "B")).toBe(false);
  // The same URL still waits.
  expect(keys.heldByOther(refreshedAppKey(old, { url: "http://127.0.0.1:5173" }) as string, "B")).toBe(true);
  // Never claimed: unknown until its set-up reads the settings.
  expect(refreshedAppKey(undefined, null)).toBeUndefined();
});
