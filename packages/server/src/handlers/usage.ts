import { type AgentAdapter, type AgentId, PlanCheckFailed, UsageRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { AccountService, type AccountServiceShape } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { UsageService, type UsageServiceShape } from "../usage/usage-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

type Deps = {
  readonly usage: Pick<UsageServiceShape, "recordPlanUsage">;
  readonly registry: { readonly get: (id: AgentId) => AgentAdapter };
  readonly accounts: Pick<AccountServiceShape, "contextFor" | "identityNote">;
};

/**
 * UI 3: the agent's no-turn usage check, stored like a turn's rate-limit events. One check per
 * account at a time: a second click waits for nothing, it is refused (the lock is released
 * whether the check succeeds or fails). An agent without a check, or a check that reports no
 * data, stores nothing.
 */
export const buildCheckPlanUsage = ({ usage, registry, accounts }: Deps) => {
  const checking = new Set<string>();
  return (accountId: string) =>
    Effect.gen(function* () {
      const context = yield* accounts
        .contextFor(accountId)
        .pipe(Effect.mapError(() => new PlanCheckFailed({ message: "This account is not usable" })));
      const adapter = registry.get(context.kind);
      if (adapter.planUsage === undefined) return { available: false, windows: 0 };
      if (checking.has(accountId)) return yield* Effect.fail(new PlanCheckFailed({ message: "A check is already running" }));
      checking.add(accountId);
      const noteIdentity = accounts.identityNote(accountId);
      const report = yield* adapter.planUsage(context).pipe(
        Effect.ensuring(Effect.sync(() => checking.delete(accountId))),
        Effect.mapError((e) => new PlanCheckFailed({ message: e.message })),
      );
      if (report.available) yield* usage.recordPlanUsage(adapter.info.id, accountId, report);
      if (report.identity !== undefined) yield* noteIdentity(report.identity);
      return { available: report.available, windows: report.windows.length };
    });
};

export const usageHandlersLayer = UsageRpcs.toLayer(
  Effect.gen(function* () {
    const usage = yield* UsageService;
    const registry = yield* AgentRegistry;
    const accounts = yield* AccountService;
    const checkPlanUsage = buildCheckPlanUsage({ usage, registry, accounts });
    return {
      GetUsageSummary: ({ timeZone, endDay, range, accountId }) =>
        usage.summary(timeZone, endDay, range, accountId).pipe(dbBoundary("GetUsageSummary")),
      WatchUsage: ({ timeZone, endDay, range, accountId }) =>
        usage.watch(timeZone, endDay, range, accountId).pipe(dbBoundaryStream("WatchUsage")),
      WatchPlanLimits: () => usage.watchPlan.pipe(dbBoundaryStream("WatchPlanLimits")),
      CheckPlanUsage: ({ accountId }) => checkPlanUsage(accountId).pipe(dbBoundary("CheckPlanUsage")),
    };
  }),
);
