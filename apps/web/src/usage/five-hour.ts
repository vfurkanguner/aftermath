import { useEffect, useMemo, useState } from "react";
import { useAccounts } from "@/data/accounts";
import { usePlanLimits } from "@/data/usage";
import { type PlanWindowView, nextReset, windowView } from "./plan-math";
import { selectedClaudeAccount } from "./selected-account";

/** setTimeout's longest wait; a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The selected Claude account's 5-hour window, live (`WatchPlanLimits`), as the sidebar's 5-hour
 * bar and the status bar's "Used" show it. `view` is null until the window is known; it re-renders
 * when the window resets. `accountId` is the account Usage's "Check now" refreshes.
 */
export function useFiveHourWindow(): { readonly accountId: string | undefined; readonly view: PlanWindowView | null } {
  const limits = usePlanLimits();
  const account = selectedClaudeAccount(useAccounts());
  const accountId = account?.id;
  const fiveHour = useMemo(
    () =>
      limits === null || accountId === undefined
        ? undefined
        : limits.rateLimits.find((l) => l.accountId === accountId && l.window === "five_hour"),
    [limits, accountId],
  );
  const [now, setNow] = useState(Date.now);
  const next = fiveHour === undefined ? null : nextReset([fiveHour], now);
  useEffect(() => {
    if (next === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(MAX_TIMEOUT_MS, Math.max(0, next - Date.now()) + 1000));
    return () => clearTimeout(id);
  }, [next]);
  useEffect(() => setNow(Date.now()), [fiveHour]);
  return { accountId, view: fiveHour === undefined ? null : windowView(fiveHour, now) };
}
