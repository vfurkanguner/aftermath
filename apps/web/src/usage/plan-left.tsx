import { ACCOUNT_KIND_INFO, type Account, type AccountKind, type ExtraUsage, type RateLimitStatus, accountLabel } from "@aftermath/contracts";
import { useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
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
 * Usage (UI v3, `UsageSlack`): "Plan limits", one card per account (Claude's, then Codex's): the
 * provider's logo, the name, the plan, "Check now", then the provider and the models its turns used; the
 * 5-hour window, the weekly window, then the per-model weekly windows, each as the share LEFT
 * ("58% left") on a thin line with its reset in words, then extra usage this month. Data: the
 * last turn's rate-limit events, or a "Check now" (the agent's no-turn usage check).
 */

const REMOVED_ACCOUNT = "Removed account";
const NO_DATA_TITLE = "No plan limits yet";
export const NO_DATA_REASON = "Appears after the first Claude turn on this account.";
export const NOT_A_PLAN = "Plan limits apply to claude.ai sign-ins only; this account uses an API key.";
/** Codex reports its 5-hour and weekly limits for a ChatGPT sign-in; an API key has none. */
export const CODEX_NO_DATA_REASON =
  "Appears after the first Codex turn on this account, or Check now. Not available with an API key.";
export const CODEX_NOT_A_PLAN = "Codex reports plan limits for ChatGPT sign-ins only; with an API key they are not available.";
/** Antigravity's allowances come from `agy usage` for a Google sign-in; a key or Vertex AI has none. */
export const ANTIGRAVITY_NO_DATA_REASON = "Check now reads what `agy usage` reports (Antigravity 1.5.22 or later). Not available with an API key or Vertex AI.";
export const ANTIGRAVITY_NOT_A_PLAN = "Antigravity reports plan allowances for Google sign-ins only; with an API key or Vertex AI they are not available.";
/** Muse reports no plan windows at all. */
export const MUSE_NO_PLAN = "Muse does not report plan limits.";
/** The empty and no-plan copy of an account's kind. */
export const planCopy = (kind: AccountKind | undefined): { readonly noData: string; readonly notAPlan: string } =>
  kind === "muse"
    ? { noData: MUSE_NO_PLAN, notAPlan: MUSE_NO_PLAN }
    : kind === "codex"
    ? { noData: CODEX_NO_DATA_REASON, notAPlan: CODEX_NOT_A_PLAN }
    : kind === "antigravity"
      ? { noData: ANTIGRAVITY_NO_DATA_REASON, notAPlan: ANTIGRAVITY_NOT_A_PLAN }
      : { noData: NO_DATA_REASON, notAPlan: NOT_A_PLAN };
/** Plan cards' order: Claude's, then Codex's, Antigravity's, then Muse's. */
const KIND_ORDER: ReadonlyArray<AccountKind> = ["claude", "codex", "antigravity", "muse"];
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

/**
 * UI v2: a share LEFT on a 4 px line in the text colour (the design's neutral bar); a window that
 * is running out (warning, danger) takes its status token instead, so low reads at a glance.
 */
const LEFT_FILL: Readonly<Record<StatusTone, string>> = {
  info: "bg-text",
  success: "bg-text",
  neutral: "bg-text",
  running: "bg-text",
  waiting: "bg-text",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
};

/** The share-left line: `role="meter"`, its value the share left, its fill the tone's (`LEFT_FILL`). */
function LeftMeter({ left, tone, label }: { left: number; tone: StatusTone; label: string }) {
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuenow={left}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${left}% left`}
      data-tone={tone}
      className="h-1 w-full overflow-hidden rounded-full bg-s3-fill-2"
    >
      <div className={cn("h-full rounded-full", LEFT_FILL[tone])} style={{ width: `${left}%` }} />
    </div>
  );
}

/** "5-hour limit", "58% left", the line, then when it resets (and how fresh the number is). */
function WindowRow({ view, now }: { view: PlanWindowView; now: number }) {
  const { left } = view;
  const amount = left === null ? STATUS_WORD[view.status] : `${left}% left`;
  return (
    <div
      data-testid="usage-rate-limit"
      data-window={view.window}
      data-status={view.status}
      data-tone={view.tone}
      data-left={view.left ?? ""}
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-baseline gap-2">
        <span className="flex-1 text-ui-base text-text">{`${view.label} limit`}</span>
        <span className={cn("font-mono text-ui-sm tabular-nums", view.tone === "danger" ? "text-danger-text" : "text-s3-muted")}>{amount}</span>
      </div>
      {left === null ? (
        <div aria-hidden className="h-1 w-full rounded-full bg-s3-fill-2" />
      ) : (
        <LeftMeter left={left} tone={view.tone} label={`${view.label} limit`} />
      )}
      <div className="flex justify-between gap-3 text-ui-sm text-s3-muted">
        {/* The words start lower case (the sidebar tooltip's); a line of its own starts upper case. */}
        <span className="first-letter:uppercase">{view.reset ?? ""}</span>
        <span>{`as of ${ago(view.observedAt, now)}`}</span>
      </div>
    </div>
  );
}

function ExtraUsageLine({ extra, overage }: { extra: ExtraUsage | null; overage: PlanWindowView | null }) {
  const left = extraLeft(extra);
  return (
    <div data-testid="usage-extra" data-reported={extra !== null || overage !== null} className="flex flex-col gap-1.5 border-t border-sidebar-line pt-3">
      <div className="flex items-baseline gap-2">
        <span className="flex-1 text-ui-base text-text">Extra usage this month</span>
        {left === null ? null : <span className={cn("font-mono text-ui-sm tabular-nums", leftTone(left) === "danger" ? "text-danger-text" : "text-s3-muted")}>{`${left}% left`}</span>}
      </div>
      {left === null ? null : <LeftMeter left={left} tone={leftTone(left)} label="Extra usage" />}
      <span className="text-ui-sm text-s3-muted">{extraText(extra, overage)}</span>
    </div>
  );
}

type CheckState = { readonly kind: "idle" } | { readonly kind: "running" } | { readonly kind: "note"; readonly text: string; readonly failed: boolean };

function CheckNow({ accountId, state, onCheck, quiet }: { accountId: string; state: CheckState; onCheck: () => void; quiet: boolean }) {
  const running = state.kind === "running";
  return (
    <Button
      data-testid={`usage-check-now-${accountId}`}
      variant={quiet ? "quiet" : "outline"}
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
  models,
  kind,
}: {
  view: PlanAccountView;
  account: Account | undefined;
  fallbackName: string | undefined;
  now: number;
  /** The selected account (the one picked last; the sidebar chip's): marked "Current". */
  current: boolean;
  /** The models its provider's turns used in the range, by label. */
  models: ReadonlyArray<string>;
  /** Its provider: the live account's, else (a removed account) the usage summary's. */
  kind: AccountKind;
}) {
  const [check, setCheck] = useState<CheckState>({ kind: "idle" });
  const name = account === undefined ? (fallbackName ?? REMOVED_ACCOUNT) : accountLabel(account);
  const plan = planName(account?.identity?.plan);
  const copy = planCopy(kind);
  const agentLabel = ACCOUNT_KIND_INFO[kind].label;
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
  // The design's order: the 5-hour window first, then weekly, then weekly per model.
  const five = view.others.find((w) => w.window === "five_hour");
  const rows = [
    ...(five === undefined ? [] : [five]),
    ...(view.weekly === null ? [] : [view.weekly]),
    ...view.others.filter((w) => w.window !== "five_hour"),
  ];
  return (
    <section
      data-testid={`rate-limits-account-${view.accountId}`}
      data-has-data={data}
      data-current={current}
      aria-label={`Plan limits: ${name}`}
      role="region"
      className="flex min-w-0 flex-col gap-3 rounded-panel border border-sidebar-line bg-surface p-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AgentMark kind={kind} className="size-5 [&_svg]:size-3" />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="min-w-0 truncate text-ui-base font-semibold text-text">{name}</h3>
            <span
              data-testid={`usage-plan-agent-${view.accountId}`}
              className="inline-flex h-5 shrink-0 items-center rounded-sm bg-s3-fill px-1.75 text-ui-xs font-medium text-s3-muted"
            >
              {plan ?? agentLabel}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <span data-testid="usage-plan-models" className="min-w-0 truncate text-ui-sm text-s3-muted" title={models.join(", ")}>
              {models.length === 0 ? agentLabel : `${agentLabel} · ${models.join(", ")}`}
            </span>
            {current ? (
              <StatusBadge data-testid="usage-current-badge" tone="info" className="shrink-0">
                Current
              </StatusBadge>
            ) : null}
          </div>
        </div>
        {canCheck && data ? <CheckNow accountId={view.accountId} state={check} onCheck={run} quiet /> : null}
      </div>
      {!data ? (
        <EmptyState
          data-testid="usage-plan-empty"
          icon="quota"
          title={NO_DATA_TITLE}
          description={apiKey ? copy.notAPlan : copy.noData}
          action={canCheck ? <CheckNow accountId={view.accountId} state={check} onCheck={run} quiet={false} /> : undefined}
          className="py-4"
        />
      ) : (
        <>
          {rows.map((w) => (
            <WindowRow key={w.window} view={w} now={now} />
          ))}
          <ExtraUsageLine extra={view.extra} overage={view.overage} />
        </>
      )}
      {check.kind === "note" ? (
        <p role={check.failed ? "alert" : undefined} className={cn("text-ui-sm", check.failed ? "text-status-danger" : "text-s3-muted")}>
          {check.text}
        </p>
      ) : null}
    </section>
  );
}

/**
 * The plan limits column: a card per live account (Claude's, then Codex's) (only `accountId`'s when the panel is
 * filtered), then any removed account that still has windows. Relative times re-render once a
 * minute while the panel is visible.
 */
export function PlanLeft({
  limits,
  extras,
  accountId,
  visible,
  accountNames,
  accountKinds,
  modelsByAccount,
}: {
  limits: ReadonlyArray<RateLimitStatus>;
  extras: ReadonlyArray<ExtraUsage>;
  /** The panel's account filter; `null`: every account. */
  accountId: string | null;
  visible: boolean;
  /** Account id to display name (removed accounts included). */
  accountNames: ReadonlyMap<string, string>;
  /** Account id to its provider (removed accounts included). */
  accountKinds: ReadonlyMap<string, AccountKind>;
  /** Account id to the labels of the models its own turns used (P8c: account × model). */
  modelsByAccount: ReadonlyMap<string, ReadonlyArray<string>>;
}) {
  const now = useMinuteNow(visible);
  const accounts = useAccounts();
  const selectedId = selectedClaudeAccount(accounts)?.id;
  // Every agent's accounts: Claude's, then Codex's (Codex reports its windows the same way).
  const live = (accounts ?? [])
    .filter((a) => accountId === null || a.id === accountId)
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const views = planAccounts(
    live.map((a) => a.id),
    limits.filter((l) => accountId === null || l.accountId === accountId),
    extras.filter((e) => accountId === null || e.accountId === accountId),
    now,
  );
  const kindOf = (id: string): AccountKind => live.find((a) => a.id === id)?.kind ?? accountKinds.get(id) ?? "claude";
  return (
    <div data-testid="usage-rate-limits" className="flex flex-col gap-3">
      {views.length === 0 ? (
        <section role="region" aria-label="Plan limits" className="rounded-panel border border-sidebar-line bg-surface p-4">
          <EmptyState data-testid="usage-plan-empty" icon="quota" title={NO_DATA_TITLE} description={NO_DATA_REASON} className="py-4" />
        </section>
      ) : (
        views.map((v) => (
          <AccountCard
            key={v.accountId}
            view={v}
            account={live.find((a) => a.id === v.accountId)}
            fallbackName={accountNames.get(v.accountId)}
            now={now}
            current={v.accountId === selectedId}
            kind={kindOf(v.accountId)}
            models={modelsByAccount.get(v.accountId) ?? []}
          />
        ))
      )}
    </div>
  );
}
