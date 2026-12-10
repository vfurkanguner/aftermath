import { useEffect, useMemo, useState } from "react";
import { StatusBadge } from "@/components/ui/status";
import { useAccounts } from "@/data/accounts";
import { usePlanLimits } from "@/data/usage";
import { nextReset, planChip } from "./plan-math";

/** setTimeout's longest wait (about 24.8 days); a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * UI 3: the sidebar Usage entry's "Plan left" summary (`Weekly 62% left`), the live Claude
 * account with the least left (a removed account's rows are not counted). Hidden with nothing current. One timer at the next reset re-renders it (no ticker),
 * so a window that resets stops showing its old share.
 */
export function UsagePlanChip() {
  const limits = usePlanLimits();
  const accounts = useAccounts();
  const live = useMemo(
    () => (accounts === null ? undefined : new Set(accounts.filter((a) => a.kind === "claude").map((a) => a.id))),
    [accounts],
  );
  const [now, setNow] = useState(Date.now);
  const next = limits === null ? null : nextReset(limits.rateLimits, now);
  useEffect(() => {
    if (next === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(MAX_TIMEOUT_MS, Math.max(0, next - Date.now()) + 1000));
    return () => clearTimeout(id);
  }, [next]);
  // A new emit is newer than the last timer: read it against the time it arrived.
  useEffect(() => setNow(Date.now()), [limits]);
  const chip = limits === null ? null : planChip(limits.rateLimits, now, live);
  if (chip === null) return null;
  return (
    <StatusBadge data-testid="usage-plan-chip" data-account-id={chip.accountId} tone={chip.tone} className="ml-auto tabular-nums">
      {chip.text}
    </StatusBadge>
  );
}
