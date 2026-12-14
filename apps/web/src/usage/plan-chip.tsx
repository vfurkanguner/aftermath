import { ACCOUNT_KIND_INFO, type Account, type PlanLimits, type RateLimitStatus, accountLabel } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { StatusBadge } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAccounts } from "@/data/accounts";
import { cn } from "@/lib/utils";
import { type PlanChip, nextReset, planChip } from "./plan-math";
import { planCopy, planName } from "./plan-left";
import { chipAccounts } from "./selected-account";

/** setTimeout's longest wait (about 24.8 days); a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** The chip with nothing current to show for the selected account. */
export const NO_DATA_MARK = "—";
const NO_DATA_TITLE = "No plan limits yet";
const RESET_TITLE = "Limits reset since the last update";
const resetReason = (account: Account): string =>
  `They refresh with the next ${ACCOUNT_KIND_INFO[account.kind].label} turn on this account, or Check now in Usage.`;

/**
 * Why an account's chip is `—`: an API key has no plan (Claude names its sign-in; Codex says so
 * after a check, so its copy says limits are not available with a key); else no current window yet.
 */
const emptyReason = (account: Account, rows: ReadonlyArray<RateLimitStatus>): { title: string; reason: string } => {
  const copy = planCopy(account.kind);
  const apiKey = account.kind === "claude" && account.identity?.authMethod != null && account.identity.authMethod !== "claude.ai";
  return apiKey
    ? { title: NO_DATA_TITLE, reason: copy.notAPlan }
    : rows.length > 0
      ? { title: RESET_TITLE, reason: resetReason(account) }
      : { title: NO_DATA_TITLE, reason: copy.noData };
};

/** Another agent's selected account under the chip's own: its reading, or why it has none. */
function OtherAccountLine({ account, chip, empty }: { account: Account; chip: PlanChip | null; empty: { title: string; reason: string } }) {
  return (
    <div data-testid="usage-plan-chip-other" data-account-id={account.id} data-has-data={chip !== null} className="flex flex-col border-t border-current/20 pt-1.5">
      <span className="flex justify-between gap-4">
        <span className="font-semibold">{`${ACCOUNT_KIND_INFO[account.kind].label} · ${accountLabel(account)}`}</span>
        {chip === null ? null : <span className="tabular-nums">{chip.text}</span>}
      </span>
      {chip === null ? <span className="opacity-70">{`${empty.title}. ${empty.reason}`}</span> : null}
    </div>
  );
}

/** The tooltip: the account's name (and plan), then each window with its share left and reset. */
function ChipTooltip({
  account,
  chip,
  empty,
  others,
}: {
  account: Account;
  chip: PlanChip | null;
  empty: { title: string; reason: string };
  others: ReadonlyArray<{ readonly account: Account; readonly chip: PlanChip | null; readonly empty: { title: string; reason: string } }>;
}) {
  const plan = planName(account.identity?.plan);
  const agent = ACCOUNT_KIND_INFO[account.kind].label;
  return (
    <div data-testid="usage-plan-chip-tooltip" className="flex min-w-48 flex-col gap-1.5 py-0.5 text-left">
      <div className="flex flex-col">
        <span data-testid="usage-plan-chip-account" className="font-semibold">
          {accountLabel(account)}
        </span>
        <span data-testid="usage-plan-chip-agent" className="opacity-70">{plan === null ? agent : `${agent} ${plan}`}</span>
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
      {others.map((o) => (
        <OtherAccountLine key={o.account.id} account={o.account} chip={o.chip} empty={o.empty} />
      ))}
    </div>
  );
}

/**
 * UI 3: the sidebar Usage entry's "Plan left" chip for the SELECTED account (the one picked last,
 * see `chipAccounts`: Claude's, or Codex's when there is no Claude account): its weekly share left (`Weekly 62% left`), or its most
 * constraining window once one is under 20 % left. Never another account's numbers: with nothing
 * current for it, `—` and a tooltip saying why. Hovering shows the account and its windows. It
 * follows a switch of account and each new limits emit live; one timer at the account's next reset
 * re-renders it (no ticker), so a window that resets stops showing its old share. Its tooltip
 * also lists the other agent's selected account (Codex): its reading, or why it has none. UI v2:
 * it sits on the sidebar's 5-hour bar, which holds the one `usePlanLimits` stream and hands it
 * `limits`.
 */
export function UsagePlanChip({ limits }: { readonly limits: PlanLimits | null }) {
  const accounts = useAccounts();
  const { primary: account, others: otherAccounts } = chipAccounts(accounts);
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
  // The other agents' selected accounts (Codex beside Claude): read from the same emit.
  const others = otherAccounts.map((other) => {
    const otherRows = limits.rateLimits.filter((l) => l.accountId === other.id);
    return { account: other, chip: planChip(otherRows, other.id, now), empty: emptyReason(other, otherRows) };
  });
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
        <ChipTooltip account={account} chip={chip} empty={empty} others={others} />
      </TooltipContent>
    </Tooltip>
  );
}
