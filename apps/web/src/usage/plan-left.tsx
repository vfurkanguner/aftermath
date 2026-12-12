import { ACCOUNT_KIND_INFO, type Account, type AccountKind, type ExtraUsage, type RateLimitStatus, accountLabel } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardBody, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { useAccounts } from "@/data/accounts";
import { checkPlanUsage, useMinuteNow } from "@/data/usage";
import { cn } from "@/lib/utils";
import {
  type PlanAccountView,
  type PlanWindowView,
  extraLeft,
  extraText,
  hasPlanData,
  leftTone,
  planAccounts,
} from "./plan-math";
import { selectedClaudeAccount } from "./selected-account";

/*
 * UI 3: "Plan left", one card per account (Claude's, then Codex's): the weekly window large, the per-model weekly
 * windows and the 5-hour window under it, each as the share LEFT with its reset in words, then
 * extra usage this month (only when reported). Data: the last turn's rate-limit events, or a
 * "Check now" (the agent's no-turn usage check).
 */

const REMOVED_ACCOUNT = "Removed account";
const NO_DATA_TITLE = "No plan limits yet";
export const NO_DATA_REASON = "Appears after the first Claude turn on this account.";
export const NOT_A_PLAN = "Plan limits apply to claude.ai sign-ins only; this account uses an API key.";
/** Codex reports its 5-hour and weekly limits for a ChatGPT sign-in; an API key has none. */
export const CODEX_NO_DATA_REASON =
  "Appears after the first Codex turn on this account, or Check now. Not available with an API key.";
export const CODEX_NOT_A_PLAN = "Codex reports plan limits for ChatGPT sign-ins only; with an API key they are not available.";
/** The empty and no-plan copy of an account's kind. */
export const planCopy = (kind: AccountKind | undefined): { readonly noData: string; readonly notAPlan: string } =>
  kind === "codex"
    ? { noData: CODEX_NO_DATA_REASON, notAPlan: CODEX_NOT_A_PLAN }
    : { noData: NO_DATA_REASON, notAPlan: NOT_A_PLAN };
const STATUS_WORD: Readonly<Record<RateLimitStatus["status"], string>> = {
  allowed: "Allowed",
  warning: "Warning",
  rejected: "Rejected",
  unknown: "Unknown",
};

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1000],
];

/**
 * `observedAt` relative to now: `5 minutes ago`, `now`. `now` is the minute ticker's, so an
 * observation newer than its last tick reads `now`, never `in 21 seconds`.
 */
const ago = (iso: string, now: number): string => {
  const diff = Math.min(0, Date.parse(iso) - now);
  if (Number.isNaN(diff)) return "";
  for (const [unit, ms] of UNITS) {
    if (Math.abs(diff) >= ms || unit === "second") return relative.format(Math.round(diff / ms), unit);
  }
  return "";
};

export const planName = (plan: string | null | undefined): string | null =>
  plan === null || plan === undefined || plan === "" ? null : plan.charAt(0).toUpperCase() + plan.slice(1);

/** A share left, as words and a meter. `hero`: the weekly window, larger. */
function WindowRow({ view, now, hero = false }: { view: PlanWindowView; now: number; hero?: boolean }) {
  const amount = view.left === null ? STATUS_WORD[view.status] : `${view.left}% left`;
  return (
    <div
      data-testid="usage-rate-limit"
      data-window={view.window}
      data-status={view.status}
      data-tone={view.tone}
      data-left={view.left ?? ""}
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className={cn("text-text", hero ? "text-ui-md font-medium" : "text-ui-base")}>{view.label}</span>
        <span className={cn("tabular-nums text-text", hero ? "text-ui-title font-semibold" : "text-ui-base")}>{amount}</span>
      </div>
      {view.left === null ? (
        <div aria-hidden className="h-1.5 w-full rounded-full bg-surface-2" />
      ) : (
        <Meter
          value={view.left}
          tone={view.tone}
          aria-label={`${view.label} left`}
          valueText={`${view.left}% left`}
        />
      )}
      <div className="flex justify-between gap-3 text-ui-xs text-text-muted">
        <span>{view.reset ?? ""}</span>
        <span>{`as of ${ago(view.observedAt, now)}`}</span>
      </div>
    </div>
  );
}

function ExtraUsageLine({ extra, overage }: { extra: ExtraUsage | null; overage: PlanWindowView | null }) {
  const left = extraLeft(extra);
  return (
    <div data-testid="usage-extra" data-reported={extra !== null || overage !== null} className="flex flex-col gap-1.5 border-t border-border pt-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-ui-base text-text">Extra usage this month</span>
        {left === null ? null : <span className="text-ui-base tabular-nums text-text">{`${left}% left`}</span>}
      </div>
      {left === null ? null : <Meter value={left} tone={leftTone(left)} aria-label="Extra usage left" valueText={`${left}% left`} />}
      <span className="text-ui-sm text-text-muted">{extraText(extra, overage)}</span>
    </div>
  );
}

type CheckState = { readonly kind: "idle" } | { readonly kind: "running" } | { readonly kind: "note"; readonly text: string; readonly failed: boolean };

function CheckNow({ accountId, state, onCheck, quiet }: { accountId: string; state: CheckState; onCheck: () => void; quiet: boolean }) {
  const running = state.kind === "running";
  return (
    <Button
      data-testid={`usage-check-now-${accountId}`}
      variant={quiet ? "ghost" : "secondary"}
      size="xs"
      disabled={running}
      onClick={onCheck}
    >
      <Icon name="refresh" size="sm" className={running ? "animate-spin" : undefined} />
      {running ? "Checking…" : "Check now"}
    </Button>
  );
}

function AccountCard({
  view,
  account,
  fallbackName,
  now,
  current,
}: {
  view: PlanAccountView;
  account: Account | undefined;
  fallbackName: string | undefined;
  now: number;
  /** The selected account (the one picked last; the sidebar chip's): marked "Current". */
  current: boolean;
}) {
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const name = account === undefined ? (fallbackName ?? REMOVED_ACCOUNT) : accountLabel(account);
  const plan = planName(account?.identity?.plan);
  const copy = planCopy(account?.kind);
  const agentLabel = ACCOUNT_KIND_INFO[account?.kind ?? "claude"].label;
  // Claude names its login (`authMethod`); Codex's API-key state shows only after a check.
  const apiKey = account?.kind === "claude" && account.identity?.authMethod != null && account.identity.authMethod !== "claude.ai";
  const canCheck = account !== undefined && !apiKey;
  const run = (): void => {
    setCheck({ kind: "running" });
    void checkPlanUsage(view.accountId).then((r) => {
      if (r.ok) {
        setCheck(r.value.available ? { kind: "idle" } : { kind: "note", text: copy.notAPlan, failed: false });
        return;
      }
      const message = "message" in r.error && typeof r.error.message === "string" ? r.error.message : "Not connected";
      setCheck({ kind: "note", text: `Check failed: ${message}`, failed: true });
    });
  };
  const data = hasPlanData(view);
  return (
    <Card data-testid={`rate-limits-account-${view.accountId}`} data-has-data={data} data-current={current} className="min-w-0">
      <CardHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <CardTitle className="truncate">{name}</CardTitle>
            {current ? (
              <StatusBadge data-testid="usage-current-badge" tone="info">
                Current
              </StatusBadge>
            ) : null}
          </div>
          <CardDescription data-testid={`usage-plan-agent-${view.accountId}`}>
            {plan === null ? agentLabel : `${agentLabel} ${plan}`}
          </CardDescription>
        </div>
        {canCheck && data ? (
          <CardAction>
            <CheckNow accountId={view.accountId} state={check} onCheck={run} quiet />
          </CardAction>
        ) : null}
      </CardHeader>
      <CardBody>
        {!data ? (
          <EmptyState
            data-testid="usage-plan-empty"
            icon="quota"
            title={NO_DATA_TITLE}
            description={apiKey ? copy.notAPlan : copy.noData}
            action={canCheck ? <CheckNow accountId={view.accountId} state={check} onCheck={run} quiet={false} /> : undefined}
            className="py-6"
          />
        ) : (
          <>
            {view.weekly === null ? null : <WindowRow view={view.weekly} now={now} hero />}
            {view.others.map((w) => (
              <WindowRow key={w.window} view={w} now={now} />
            ))}
            <ExtraUsageLine extra={view.extra} overage={view.overage} />
          </>
        )}
        {check.kind === "note" ? (
          <p role={check.failed ? "alert" : undefined} className={cn("text-ui-sm", check.failed ? "text-status-danger" : "text-text-muted")}>
            {check.text}
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}

/**
 * The "Plan left" section: a card per live account (Claude's, then Codex's) (only `accountId`'s when the panel is
 * filtered), then any removed account that still has windows. Relative times re-render once a
 * minute while the panel is visible.
 */
export function PlanLeft({
  limits,
  extras,
  accountId,
  visible,
  accountNames,
}: {
  limits: ReadonlyArray<RateLimitStatus>;
  extras: ReadonlyArray<ExtraUsage>;
  /** The panel's account filter; `null`: every account. */
  accountId: string | null;
  visible: boolean;
  /** Account id to display name (removed accounts included). */
  accountNames: ReadonlyMap<string, string>;
}) {
  const now = useMinuteNow(visible);
  const accounts = useAccounts();
  const selectedId = selectedClaudeAccount(accounts)?.id;
  // Every agent's accounts: Claude's, then Codex's (Codex reports its windows the same way).
  const live = (accounts ?? [])
    .filter((a) => accountId === null || a.id === accountId)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "claude" ? -1 : 1));
  const views = planAccounts(
    live.map((a) => a.id),
    limits.filter((l) => accountId === null || l.accountId === accountId),
    extras.filter((e) => accountId === null || e.accountId === accountId),
    now,
  );
  return (
    <Section data-testid="usage-rate-limits" title="Plan left" grouped={false}>
      {views.length === 0 ? (
        <Card>
          <EmptyState data-testid="usage-plan-empty" icon="quota" title={NO_DATA_TITLE} description={NO_DATA_REASON} />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 @2xl/usage:grid-cols-2">
          {views.map((v) => (
            <AccountCard
              key={v.accountId}
              view={v}
              account={live.find((a) => a.id === v.accountId)}
              fallbackName={accountNames.get(v.accountId)}
              now={now}
              current={v.accountId === selectedId}
            />
          ))}
        </div>
      )}
    </Section>
  );
}
