import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccountContext,
  type AgentAdapter,
  AgentError,
  type PlanLimits,
  type PlanUsageReport,
} from "@aftermath/contracts";
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { buildCheckPlanUsage } from "../handlers/usage.js";
import { UsageService, usageServiceLayer } from "./usage-service.js";

/*
 * UI 3: the no-turn usage check on a real database. `recordPlanUsage` stores the windows under the
 * account itself (not the default one), marks a full window rejected, keeps or drops extra usage,
 * and clears the windows a check speaks for but no longer reports; `watchPlan` emits after it.
 * `CheckPlanUsage` refuses a second check of one account and releases its lock on failure.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(body: Effect.Effect<A, unknown, UsageService | SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "plan-usage-"));
  dirs.push(dir);
  const layer = Layer.provideMerge(usageServiceLayer, dbLayer(dir));
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const FUTURE = new Date(Date.now() + 3 * 86_400_000).toISOString();
const report = (windows: PlanUsageReport["windows"], extraUsage: PlanUsageReport["extraUsage"] = null): PlanUsageReport => ({
  available: true,
  windows,
  extraUsage,
});
const windowsOf = (limits: PlanLimits, accountId: string) =>
  limits.rateLimits
    .filter((l) => l.accountId === accountId)
    .map((l) => l.window)
    .sort();

test("a check's windows land on its account; a full one is rejected; extra usage is kept, then dropped", async () => {
  const limits = await run(
    Effect.gen(function* () {
      const usage = yield* UsageService;
      yield* usage.recordPlanUsage(
        "claude",
        "acct-2",
        report(
          [
            { window: "five_hour", usedPct: 100, resetsAt: FUTURE },
            { window: "seven_day", usedPct: 40, resetsAt: FUTURE },
          ],
          { enabled: true, spent: 12.5, limit: 50, currency: "USD" },
        ),
      );
      const first = yield* usage.planLimits;
      yield* usage.recordPlanUsage("claude", "acct-2", report([{ window: "seven_day", usedPct: 41, resetsAt: FUTURE }]));
      return { first, second: yield* usage.planLimits };
    }),
  );
  expect(windowsOf(limits.first, "acct-2")).toEqual(["five_hour", "seven_day"]);
  expect(limits.first.rateLimits.every((l) => l.accountId === "acct-2")).toBe(true);
  expect(limits.first.rateLimits.find((l) => l.window === "five_hour")?.status).toBe("rejected");
  expect(limits.first.rateLimits.find((l) => l.window === "seven_day")?.status).toBe("allowed");
  expect(limits.first.extraUsage).toMatchObject([{ accountId: "acct-2", spent: 12.5, limit: 50 }]);
  // The second check left out the 5-hour window and extra usage: neither is current any more.
  expect(windowsOf(limits.second, "acct-2")).toEqual(["seven_day"]);
  expect(limits.second.extraUsage).toEqual([]);
});

test("a model-scoped window the check stops reporting is cleared; a turn's other windows and other accounts are not", async () => {
  const limits = await run(
    Effect.gen(function* () {
      const usage = yield* UsageService;
      yield* usage.recordRateLimit("claude", { type: "rate-limit", window: "overage", status: "allowed", usedPct: 10, resetsAt: FUTURE });
      yield* usage.recordPlanUsage(
        "claude",
        "acct-3",
        report([
          { window: "seven_day", usedPct: 10, resetsAt: FUTURE },
          { window: "seven_day_opus", usedPct: 20, resetsAt: FUTURE },
          { window: "seven_day_model:Fable", usedPct: 30, resetsAt: FUTURE },
        ]),
      );
      yield* usage.recordPlanUsage("claude", "acct-4", report([{ window: "seven_day_opus", usedPct: 5, resetsAt: FUTURE }]));
      yield* usage.recordPlanUsage("claude", "acct-3", report([{ window: "seven_day", usedPct: 11, resetsAt: FUTURE }]));
      return yield* usage.planLimits;
    }),
  );
  expect(windowsOf(limits, "acct-3")).toEqual(["seven_day"]);
  expect(windowsOf(limits, "acct-4")).toEqual(["seven_day_opus"]);
  expect(limits.rateLimits.some((l) => l.window === "overage")).toBe(true);
});

test("watchPlan emits the stored check", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const usage = yield* UsageService;
      const first = yield* Deferred.make<void>();
      const fiber = yield* usage.watchPlan.pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.filter((l) => l.rateLimits.some((r) => r.accountId === "acct-5")),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(first);
      yield* usage.recordPlanUsage("claude", "acct-5", report([{ window: "seven_day", usedPct: 1, resetsAt: FUTURE }]));
      return yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"));
    }),
  );
  expect([...seen].map((l) => windowsOf(l, "acct-5"))).toEqual([["seven_day"]]);
});

// ---------------------------------------------------------------- CheckPlanUsage

const context = (id: string): AccountContext => ({ id, kind: "claude", configDir: null });

const fakes = (planUsage: AgentAdapter["planUsage"]) => {
  const recorded: Array<{ accountId: string; report: PlanUsageReport }> = [];
  const named: Array<{ accountId: string; email: string | null; plan: string | null }> = [];
  const check = buildCheckPlanUsage({
    usage: {
      recordPlanUsage: (_agent, accountId, r) => Effect.sync(() => void recorded.push({ accountId, report: r })),
    },
    registry: { get: () => ({ info: { id: "claude" }, planUsage }) as unknown as AgentAdapter },
    accounts: {
      contextFor: (id) => Effect.succeed(context(id)),
      identityNote: (accountId) => (who) => Effect.sync(() => void named.push({ accountId, ...who })),
    },
  });
  return { check, recorded, named };
};

test("a second check of one account while one runs is refused; another account's is not", async () => {
  const gate = Effect.runSync(Deferred.make<void>());
  const { check } = fakes(() => Deferred.await(gate).pipe(Effect.as(report([]))));
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(check("a"));
      yield* Effect.yieldNow;
      const second = yield* Effect.exit(check("a"));
      const other = yield* Effect.forkChild(check("b"));
      yield* Deferred.succeed(gate, undefined);
      return { second, first: yield* Fiber.join(first), other: yield* Fiber.join(other) };
    }),
  );
  expect(Exit.isFailure(result.second)).toBe(true);
  expect(JSON.stringify(result.second)).toContain("A check is already running");
  expect(result.first).toEqual({ available: true, windows: 0 });
  expect(result.other).toEqual({ available: true, windows: 0 });
});

test("a failed check releases the lock; a check without plan limits stores nothing", async () => {
  let fail = true;
  const { check, recorded } = fakes(() =>
    fail ? Effect.fail(new AgentError({ message: "login expired" })) : Effect.succeed({ available: false, windows: [], extraUsage: null }),
  );
  const failed = await Effect.runPromise(Effect.exit(check("a")));
  expect(Exit.isFailure(failed)).toBe(true);
  expect(JSON.stringify(failed)).toContain("login expired");
  fail = false;
  expect(await Effect.runPromise(check("a"))).toEqual({ available: false, windows: 0 });
  expect(recorded).toEqual([]);
});

test("an available check is recorded under the account it was asked for", async () => {
  const { check, recorded } = fakes(() => Effect.succeed(report([{ window: "seven_day", usedPct: 3, resetsAt: FUTURE }])));
  expect(await Effect.runPromise(check("acct-9"))).toEqual({ available: true, windows: 1 });
  expect(recorded.map((r) => r.accountId)).toEqual(["acct-9"]);
});

test("a check that finds who is signed in names the account, and one that does not leaves it", async () => {
  const who = { email: "a@example.com", plan: "plus" };
  const { check, named } = fakes((a) => Effect.succeed(a.id === "x" ? { ...report([]), identity: who } : report([])));
  await Effect.runPromise(Effect.andThen(check("x"), check("y")));
  expect(named).toEqual([{ accountId: "x", ...who }]);
});
