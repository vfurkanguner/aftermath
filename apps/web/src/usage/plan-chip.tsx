import { type Account, type PlanLimits, type RateLimitStatus, accountLabel } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { StatusBadge } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAccounts } from "@/data/accounts";
import { cn } from "@/lib/utils";
import { type PlanChip, nextReset, planChip } from "./plan-math";
import { NO_DATA_REASON, NOT_A_PLAN, planName } from "./plan-left";
import { selectedClaudeAccount } from "./selected-account";

/** setTimeout's longest wait (about 24.8 days); a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The chip with nothing current to show for the selected account. */
export const NO_DATA_MARK = "—";
const NO_DATA_TITLE = "No plan limits yet";
const RESET_TITLE = "Limits reset since the last update";
const RESET_REASON = "They refresh with the next Claude turn on this account, or Check now in Usage.";

/** Why the selected account's chip is `—`: an API key has no plan; else no current window yet. */
const emptyReason = (account: Account, rows: ReadonlyArray<RateLimitStatus>): { title: string; reason: string } =>
  account.identity?.authMethod != null && account.identity.authMethod !== "claude.ai"
    ? { title: NO_DATA_TITLE, reason: NOT_A_PLAN }
    : rows.length > 0
      ? { title: RESET_TITLE, reason: RESET_REASON }
      : { title: NO_DATA_TITLE, reason: NO_DATA_REASON };

/** The tooltip: the account's name (and plan), then each window with its share left and reset. */
function ChipTooltip({ account, chip, empty }: { account: Account; chip: PlanChip | null; empty: { title: string; reason: string } }) {
  const plan = planName(account.identity?.plan);
  return (
    <div data-testid="usage-plan-chip-tooltip" className="flex min-w-48 flex-col gap-1.5 py-0.5 text-left">
      <div className="flex flex-col">
        <span data-testid="usage-plan-chip-account" className="font-semibold">
          {accountLabel(account)}
        </span>
        {plan === null ? null : <span className="opacity-70">{`Claude ${plan}`}</span>}
      </div>
      {chip === null ? (
        <div data-testid="usage-plan-chip-reason" className="flex flex-col">
          <span>{empty.title}</span>
          <span className="opacity-70">{empty.reason}</span>
        </div>
      ) : (
        <ul className="flex flex-col gap-1">
          {chip.windows.map((w) => (
            <li key={w.window} data-testid="usage-plan-chip-window" data-window={w.window} className="flex flex-col">
              <span className="flex justify-between gap-4">
                <span className={cn(w.window === chip.window && "font-semibold")}>{w.label}</span>
                <span className="tabular-nums">{`${w.left}% left`}</span>
              </span>
              {w.reset === null ? null : <span className="opacity-70">{w.reset}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * UI 3: the sidebar Usage entry's "Plan left" chip for the SELECTED account (the one picked last,
 * see `selectedClaudeAccount`): its weekly share left (`Weekly 62% left`), or its most
 * constraining window once one is under 20 % left. Never another account's numbers: with nothing
 * current for it, `—` and a tooltip saying why. Hovering shows the account and its windows. It
 * follows a switch of account and each new limits emit live; one timer at the account's next reset
 * re-renders it (no ticker), so a window that resets stops showing its old share. UI v2: it sits
 * on the sidebar's 5-hour bar, which holds the one `usePlanLimits` stream and hands it `limits`.
 */
export function UsagePlanChip({ limits }: { readonly limits: PlanLimits | null }) {
  const accounts = useAccounts();
  const account = selectedClaudeAccount(accounts);
  const accountId = account?.id;
  const rows = useMemo(
    () => (limits === null || accountId === undefined ? [] : limits.rateLimits.filter((l) => l.accountId === accountId)),
    [limits, accountId],
  );
  const [now, setNow] = useState(Date.now);
  const next = nextReset(rows, now);
  useEffect(() => {
    if (next === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(MAX_TIMEOUT_MS, Math.max(0, next - Date.now()) + 1000));
    return () => clearTimeout(id);
  }, [next]);
  // A new emit (or another account) is newer than the last timer: read it against now.
  useEffect(() => setNow(Date.now()), [rows]);
  if (account === undefined || limits === null) return null;
  const chip = planChip(rows, account.id, now);
  const empty = emptyReason(account, rows);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <StatusBadge
          data-testid="usage-plan-chip"
          data-account-id={account.id}
          data-window={chip?.window ?? ""}
          data-has-data={chip !== null}
          tone={chip?.tone ?? "neutral"}
          aria-label={chip === null ? `${accountLabel(account)}: ${empty.title}` : `${accountLabel(account)}: ${chip.text}`}
          // The Usage entry has its own tooltip: over the chip, only the chip's shows.
          onPointerMove={(e) => e.stopPropagation()}
          className="ml-auto tabular-nums"
        >
          {chip === null ? NO_DATA_MARK : chip.text}
        </StatusBadge>
      </TooltipTrigger>
      <TooltipContent side="right">
        <ChipTooltip account={account} chip={chip} empty={empty} />
      </TooltipContent>
    </Tooltip>
  );
}
