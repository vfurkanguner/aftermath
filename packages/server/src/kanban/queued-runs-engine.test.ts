import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_AUTO_PULL_KEY_PREFIX, BOARD_MAX_RUNNING_KEY } from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Usage from "../db/usage.js";
import { accountWideWindow, observedAccountLimits, queuedAgentWhy } from "./account-limits.js";
import { projectKey } from "./e2e-config.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";

/*
 * AFT-527 (2026-12-16): AFT-456 and AFT-457 were moved to In progress and their runs stayed queued
 * for over an hour, with free slots, no `not_before` and a rate-limit streak of 0, while other
 * accounts' cards started at once; "Resume now" answered `resumed: true`. What held them was the
 * engine's in-memory account limit: every dispatch noted each `rejected` window of `rate_limits` (a
 * usage check marks a window at 100% rejected, a model's own weekly window included), and the limit
 * only ever grew: a later check reporting the window allowed never lifted it.
 *
 * Through the real engine on a real database (chat, accounts and thread hub stubbed): one agent
 * slot, held by outside work; an In progress card resumed while it is held is queued. A run that
 * starts leaves `queued` (here its start then fails: there is no git repository, which is fine:
 * it was dispatched).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = "claude-default";

/** A service whose every method returns a no-op Effect (or `idle` for a thread's status). */
const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      if (key === "status") return () => "idle";
      return () => Effect.void;
    },
  }) as T;

const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>({ get: () => Effect.succeed({ status: "ok" }) })),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

type Engine = KanbanEngine["Service"];

/**
 * One auto-pull project with `card-1` and `card-3` In progress (interrupted, so Resume starts them) and `card-2`
 * in To do flagged (the dispatcher looks at the project and reads the account limits, but never
 * starts it); one agent slot. Then `body`.
 */
const withEngine = <A>(body: (engine: Engine) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "queued-runs-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const base = { projectId: project.id, description: "", agent: "claude" as const, model: "m", permissionMode: "auto" as const, accountId: ACCOUNT };
      yield* Cards.insert({ ...base, id: "card-1", column: "in_progress", rank: "a0", title: "AFT-456" });
      yield* Cards.setAttention("card-1", "interrupted", null);
      yield* Cards.insert({ ...base, id: "card-3", column: "in_progress", rank: "a1", title: "AFT-457" });
      yield* Cards.setAttention("card-3", "interrupted", null);
      yield* Cards.insert({ ...base, id: "card-2", column: "todo", rank: "a0", title: "held in To do" });
      yield* Cards.setAttention("card-2", "failed", "x");
      yield* Settings.set(BOARD_MAX_RUNNING_KEY, "1");
      yield* Settings.set(projectKey(BOARD_AUTO_PULL_KEY_PREFIX, project.id), "true");
      // Built in this test's scope: the engine's background work (dispatches, timers) lives with it.
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: dir, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      return yield* body(engine);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

/** Polls `check` every 20 ms for up to `ms`; its last value. */
const until = <A>(check: Effect.Effect<A, unknown, SqlClient.SqlClient>, ok: (a: A) => boolean, ms = 3_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms;
    for (;;) {
      const a = yield* check;
      if (ok(a) || Date.now() >= deadline) return a;
      yield* Effect.sleep("20 millis");
    }
  });

const stateOf = (runId: string) => CardRuns.get(runId).pipe(Effect.map((r) => Option.getOrThrow(r).state));
/**
 * The run's phase in the engine: `queued` while it waits; once dispatched it is `starting` (its DB
 * row stays `queued` until its turn is claimed) or gone (its start failed).
 */
const phaseOf = (engine: Engine, runId: string, cardId = "card-1") =>
  Effect.sync(() => {
    const live = engine.liveRunOf(cardId);
    return live === undefined || live.id !== runId ? "gone" : live.phase;
  });

/** A usage check's report of the account's `window` (`usedPct` ≥ 100: rejected), resetting in 2 days. */
const planCheck = (window: string, usedPct: number) =>
  Usage.upsertRateLimit(
    "claude",
    {
      type: "rate-limit",
      window,
      status: usedPct >= 100 ? "rejected" : "allowed",
      usedPct,
      resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    },
    new Date().toISOString(),
    undefined,
    ACCOUNT,
  );

/** Resumes `card-1` while the only agent slot is held: its run is queued. Its id. */
const queueBehindFullSlots = (engine: Engine) =>
  Effect.gen(function* () {
    expect(yield* engine.acquireExternalSlot("outside")).toBe(true);
    const start = yield* engine.resume("card-1", "local");
    expect(start).toMatchObject({ queued: true });
    const runId = start!.runId;
    expect(yield* stateOf(runId)).toBe("queued");
    return runId;
  });

describe("AFT-527: a queued card run starts once nothing holds it", () => {
  test("queued while every slot is taken (the badge says so), it starts when the slot frees", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        const runId = yield* queueBehindFullSlots(engine);
        expect(engine.waitingForOf("card-1")).toBe("agent-slot");
        yield* engine.releaseExternalSlot("outside");
        expect(yield* until(phaseOf(engine, runId), (p) => p !== "queued")).not.toBe("queued");
      }),
    );
  });

  test("an account limit a later usage check lifted no longer holds the run: it starts at the next promotion", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        const runId = yield* queueBehindFullSlots(engine);
        // The usage check finds the account's weekly window used up; a dispatch reads it.
        yield* planCheck("seven_day", 100);
        yield* engine.promoteQueued;
        expect(yield* until(Effect.sync(() => engine.waitingForOf("card-1")), (w) => w === "rate-limit")).toBe("rate-limit");
        expect(engine.retryAtOf("card-1")).not.toBeNull();
        // The slot frees: the limit still holds it (the window is still rejected).
        yield* engine.releaseExternalSlot("outside");
        yield* Effect.sleep("200 millis");
        expect(yield* phaseOf(engine, runId)).toBe("queued");
        expect(engine.waitingForOf("card-1")).toBe("rate-limit");
        // The next usage check reports the window allowed again: the run starts.
        yield* planCheck("seven_day", 40);
        yield* engine.promoteQueued;
        expect(yield* until(phaseOf(engine, runId), (p) => p !== "queued")).not.toBe("queued");
      }),
    );
  });

  test("a model's own weekly window used up never holds the whole account's queued runs", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        const runId = yield* queueBehindFullSlots(engine);
        yield* planCheck("seven_day_model:Fable", 100);
        yield* engine.promoteQueued;
        yield* Effect.sleep("200 millis");
        expect(engine.waitingForOf("card-1")).toBe("agent-slot");
        yield* engine.releaseExternalSlot("outside");
        expect(yield* until(phaseOf(engine, runId), (p) => p !== "queued")).not.toBe("queued");
      }),
    );
  });

  test("review: a run failing while a model's own window is used up never holds the account's other runs", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        yield* planCheck("seven_day_model:Fable", 100);
        // card-1 starts (a free slot) and its start fails (no git repository here).
        const first = yield* engine.resume("card-1", "local");
        expect(first).toMatchObject({ queued: false });
        expect(yield* until(phaseOf(engine, first!.runId), (p) => p === "gone")).toBe("gone");
        // Its failure is no account-wide rate limit: card-3 on the same account starts at once.
        const other = yield* engine.resume("card-3", "local");
        expect(engine.waitingForOf("card-3")).not.toBe("rate-limit");
        expect(other).toMatchObject({ queued: false });
      }),
    );
  });

  test("review: a queued run whose card is not in its run's column says so, and Resume now does not claim it", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        const runId = yield* queueBehindFullSlots(engine);
        // The card leaves In progress behind the engine's back (no move stops its run).
        yield* Cards.move("card-1", "review", "a0");
        yield* engine.releaseExternalSlot("outside");
        expect(yield* until(Effect.sync(() => engine.waitingForOf("card-1")), (w) => w === "card-moved")).toBe("card-moved");
        expect(yield* phaseOf(engine, runId)).toBe("queued");
        expect(yield* engine.resumeNow("card-1")).toBe(false);
        // Back in its column: the next promotion starts it.
        yield* Cards.move("card-1", "in_progress", "a0");
        yield* engine.promoteQueued;
        expect(yield* until(phaseOf(engine, runId), (p) => p !== "queued")).not.toBe("queued");
      }),
    );
  });

  test("Resume now starts a queued run its account's limit holds; on a run that only waits for a slot it changes nothing", async () => {
    await withEngine((engine) =>
      Effect.gen(function* () {
        const runId = yield* queueBehindFullSlots(engine);
        // Only the slot holds it: nothing to resume (the tool says what it waits for).
        expect(yield* engine.resumeNow("card-1")).toBe(false);
        yield* planCheck("seven_day", 100);
        yield* engine.promoteQueued;
        expect(yield* until(Effect.sync(() => engine.waitingForOf("card-1")), (w) => w === "rate-limit")).toBe("rate-limit");
        yield* engine.releaseExternalSlot("outside");
        yield* Effect.sleep("200 millis");
        expect(yield* phaseOf(engine, runId)).toBe("queued");
        // "Resume now": the limit is bypassed for this run, which starts at once.
        expect(yield* engine.resumeNow("card-1")).toBe(true);
        expect(yield* until(phaseOf(engine, runId), (p) => p !== "queued")).not.toBe("queued");
      }),
    );
  });
});

describe("account-limits", () => {
  const NOW = Date.parse("2026-12-16T08:20:00.000Z");
  const later = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
  const row = (accountId: string, window: string, status: "rejected" | "allowed", resetsAt: string | null) => ({ accountId, window, status, resetsAt });

  test("a model's own window never limits the account; the plan's do", () => {
    expect(accountWideWindow("five_hour")).toBe(true);
    expect(accountWideWindow("seven_day")).toBe(true);
    expect(accountWideWindow("overage")).toBe(true);
    expect(accountWideWindow("unknown")).toBe(true);
    expect(accountWideWindow("seven_day_opus")).toBe(false);
    expect(accountWideWindow("seven_day_sonnet")).toBe(false);
    expect(accountWideWindow("seven_day_model:Fable")).toBe(false);
  });

  test("per account, the latest future reset of its rejected account-wide windows", () => {
    const limits = observedAccountLimits(
      [
        row("a", "five_hour", "rejected", later(1)),
        row("a", "seven_day", "rejected", later(30)),
        row("b", "seven_day_model:Fable", "rejected", later(30)),
        row("c", "five_hour", "allowed", later(2)),
        row("d", "five_hour", "rejected", later(-1)),
        row("e", "five_hour", "rejected", null),
      ],
      NOW,
    );
    expect([...limits]).toEqual([["a", NOW + 30 * 3_600_000]]);
  });

  test("a queued agent run's reason, in the order the promotion checks", () => {
    const free = { cardMoved: false, retryWaiting: false, needsLogin: false, limited: false, dispatchHeld: false, threadBusy: false, agentSlotFree: true };
    expect(queuedAgentWhy(free)).toBe("dispatcher");
    expect(queuedAgentWhy({ ...free, agentSlotFree: false })).toBe("agent-slot");
    expect(queuedAgentWhy({ ...free, agentSlotFree: false, threadBusy: true })).toBe("thread-busy");
    expect(queuedAgentWhy({ ...free, agentSlotFree: false, dispatchHeld: true })).toBe("dispatch-hold");
    expect(queuedAgentWhy({ ...free, agentSlotFree: false, limited: true })).toBe("rate-limit");
    expect(queuedAgentWhy({ ...free, limited: true, needsLogin: true })).toBe("account-login");
    expect(queuedAgentWhy({ ...free, limited: true, retryWaiting: true })).toBe("retry");
    expect(queuedAgentWhy({ ...free, retryWaiting: true, agentSlotFree: false, cardMoved: true })).toBe("card-moved");
  });
});
