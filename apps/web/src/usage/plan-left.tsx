import { type Account, ACCOUNT_KIND_INFO, ACCOUNT_KINDS, type AccountKind, accountLabel, accountSignedIn, type ExtraUsage, isMoreAgent, type RateLimitStatus } from "@aftermath/contracts";
import { useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { StatusTone } from "@/components/ui/status";
import { useAccounts } from "@/data/accounts";
import { checkPlanUsage, useMinuteNow } from "@/data/usage";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import {
  type PlanAccountView,
  type PlanWindowView,
  extraLeft,
  extraText,
  hasPlanData,
  leftTone,
  planAccounts,
  planName,
  windowLine,
} from "./plan-math";
import { selectedAccountOf } from "./selected-account";

/*
 * Usage's accounts (Usage.dc.html): a row per account (Claude's, then Codex's, and so on): who it
 * is, each plan window as the share LEFT ("58% left") on a thin line with when it resets or runs
 * out, and "In use" or Use at the end; extra usage this month on a line of its own. Data: the last
 * turn's rate-limit events, or a check (the agent's no-turn usage check).
 */

const REMOVED_ACCOUNT = "Removed account";
const NO_DATA = "No limits yet. They appear after the first turn.";
const NO_ACCOUNT = "No agent is signed in. Add an account to see its limits.";
export const NO_DATA_REASON = "Appears after the first Claude turn on this account.";
export const NOT_A_PLAN = "Plan limits apply to claude.ai sign-ins only; this account uses an API key.";
/** Codex reports its 5-hour and weekly limits for a ChatGPT sign-in; an API key has none. */
export const CODEX_NO_DATA_REASON =
  "Appears after the first Codex turn on this account, or Check now. Not available with an API key.";
export const CODEX_NOT_A_PLAN = "Codex reports plan limits for ChatGPT sign-ins only; with an API key they are not available.";
/** Antigravity's allowances come from `agy usage` for a Google sign-in; a key or Vertex AI has none. */
export const ANTIGRAVITY_NO_DATA_REASON = "Check now reads what `agy usage` reports (Antigravity 1.5.22 or later). Not available with an API key or Vertex AI.";
export const ANTIGRAVITY_NOT_A_PLAN = "Antigravity reports plan allowances for Google sign-ins only; with an API key or Vertex AI they are not available.";
/** Muse and the further agents report no plan windows at all. */
export const reportsNoPlan = (kind: AccountKind | undefined): boolean => kind === "muse" || (kind !== undefined && isMoreAgent(kind));
export const noPlanCopy = (kind: AccountKind): string => `${ACCOUNT_KIND_INFO[kind].label} does not report plan limits`;
/** The empty and no-plan copy of an account's kind. */
export const planCopy = (kind: AccountKind | undefined): { readonly noData: string; readonly notAPlan: string } =>
  kind !== undefined && reportsNoPlan(kind)
    ? { noData: `${noPlanCopy(kind)}.`, notAPlan: `${noPlanCopy(kind)}.` }
    : kind === "codex"
    ? { noData: CODEX_NO_DATA_REASON, notAPlan: CODEX_NOT_A_PLAN }
    : kind === "antigravity"
      ? { noData: ANTIGRAVITY_NO_DATA_REASON, notAPlan: ANTIGRAVITY_NOT_A_PLAN }
      : { noData: NO_DATA_REASON, notAPlan: NOT_A_PLAN };
/** The rows' order: Claude's, then Codex's, Antigravity's, Muse's, then the further agents'. */
const KIND_ORDER: ReadonlyArray<AccountKind> = ACCOUNT_KINDS;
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
      className="h-1.25 w-full overflow-hidden rounded-full bg-s3-fill-2"
    >
      <div className={cn("h-full rounded-full", LEFT_FILL[tone])} style={{ width: `${left}%` }} />
    </div>
  );
}

/** The amount left in the theme's text, or in the window's own warning colour. */
const LEFT_TEXT: Partial<Record<StatusTone, string>> = { warning: "text-status-warning", danger: "text-danger-text" };

/** "5-hour", "58% left", the line, then when it resets, or when it runs out before that. */
function WindowCell({ view, now, group }: { readonly view: PlanWindowView; readonly now: number; /** Whose allowance it is, where the account has several. */ readonly group?: string }) {
  const { left } = view;
  const label = group === undefined ? view.label.replace(" · ", ", ") : `${view.label}, ${group}`;
  const line = windowLine(view, now);
  return (
    <div
      data-testid="usage-rate-limit"
      data-window={view.window}
      data-status={view.status}
      data-tone={view.tone}
      data-left={left ?? ""}
      title={`As of ${ago(view.observedAt, now)}`}
      className="min-w-34 flex-1"
    >
      <div className="flex items-baseline gap-2 text-ui-base whitespace-nowrap">
        <span className="min-w-0 flex-1 truncate text-s3-muted">{label}</span>
        <span className={cn("font-semibold tabular-nums", LEFT_TEXT[view.tone] ?? "text-text")}>
          {left === null ? STATUS_WORD[view.status] : `${left}%`}
          {left === null ? null : <span className="font-normal text-s3-muted"> left</span>}
        </span>
      </div>
      <div className="mt-2.25">{left === null ? <div aria-hidden className="h-1.25 w-full rounded-full bg-s3-fill-2" /> : <LeftMeter left={left} tone={view.tone} label={label} />}</div>
      <div className="mt-2 min-h-4 truncate text-ui-sm text-s3-muted">
        {line.warn === null ? null : <span data-testid="usage-runs-out" className="text-text">{`${line.warn} · `}</span>}
        {line.text}
      </div>
    </div>
  );
}

function ExtraUsageLine({ extra, overage }: { readonly extra: ExtraUsage | null; readonly overage: PlanWindowView | null }) {
  const text = extraText(extra, overage);
  if (text === null) return null;
  const left = extraLeft(extra) ?? overage?.left ?? null;
  const used = left === null ? null : 100 - left;
  return (
    <div data-testid="usage-extra" className="flex min-h-10 flex-wrap items-center gap-x-3 border-t border-sidebar-line px-4.5 text-ui-sm text-s3-muted tabular-nums">
      <span className="text-text">Extra usage</span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {used === null ? null : (
        <>
          <span role="meter" aria-label="Extra usage" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${used}% used`} className="h-1 w-40 overflow-hidden rounded-full bg-s3-fill-2">
            <span className={cn("block h-full", leftTone(left) === "danger" ? LEFT_FILL.danger : "bg-text")} style={{ width: `${used}%` }} />
          </span>
          <span>{`${used}% used`}</span>
        </>
      )}
    </div>
  );
}

export type CheckState = { readonly kind: "idle" } | { readonly kind: "running" } | { readonly kind: "note"; readonly text: string; readonly failed: boolean };
const IDLE: CheckState = { kind: "idle" };

const NOT_SIGNED_IN = "This account is not signed in.";

/** Claude names its login (`authMethod`); Codex's API-key state shows only after a check. */
const usesApiKey = (account: Account | undefined): boolean => account?.kind === "claude" && account.identity?.authMethod != null && account.identity.authMethod !== "claude.ai";

export interface PlanChecks {
  readonly of: (accountId: string) => CheckState;
  readonly run: (account: Account) => void;
  /** Checks every account whose agent reports plan limits. */
  readonly runAll: () => void;
  readonly running: boolean;
}

/** The checks the page has asked for, by account: a row's "Check now" and the header's Refresh. */
export function usePlanChecks(): PlanChecks {
  const accounts = useAccounts();
  const [states, setStates] = useState<Readonly<Record<string, CheckState>>>({});
  const put = (id: string, state: CheckState): void => setStates((s) => ({ ...s, [id]: state }));
  const run = (account: Account): void => {
    if (states[account.id]?.kind === "running") return;
    put(account.id, { kind: "running" });
    void checkPlanUsage(account.id).then((r) => {
      if (r.ok) {
        put(account.id, r.value.available ? IDLE : { kind: "note", text: planCopy(account.kind).notAPlan, failed: false });
        return;
      }
      const message = "message" in r.error && typeof r.error.message === "string" ? r.error.message : "Not connected";
      put(account.id, { kind: "note", text: `Check failed: ${message}`, failed: true });
    });
  };
  return {
    of: (id) => states[id] ?? IDLE,
    run,
    runAll: () => {
      for (const a of accounts ?? []) if (!reportsNoPlan(a.kind) && accountSignedIn(a) && !usesApiKey(a)) run(a);
    },
    running: Object.values(states).some((s) => s.kind === "running"),
  };
}

/** The drawn 30 px outline button. */
export const USAGE_BUTTON = "h-7.5 rounded-lg px-3 text-ui-base font-medium shadow-hairline";

function AccountRow({
  view,
  account,
  fallbackName,
  now,
  current,
  models,
  kind,
  checks,
}: {
  readonly view: PlanAccountView;
  readonly account: Account | undefined;
  readonly fallbackName: string | undefined;
  readonly now: number;
  /** Its agent's selected account: new threads start on it. */
  readonly current: boolean;
  /** The models its own turns used in the range, by label. */
  readonly models: ReadonlyArray<string>;
  /** Its provider: the live account's, else (a removed account) the usage summary's. */
  readonly kind: AccountKind;
  readonly checks: PlanChecks;
}) {
  const [refused, setRefused] = useState<string | null>(null);
  const check = checks.of(view.accountId);
  const name = account === undefined ? (fallbackName ?? REMOVED_ACCOUNT) : accountLabel(account);
  const plan = planName(account?.identity?.plan);
  const copy = planCopy(kind);
  const agentLabel = ACCOUNT_KIND_INFO[kind].label;
  const under = [name === agentLabel ? null : agentLabel, plan].filter((s) => s !== null).join(" · ");
  const apiKey = usesApiKey(account);
  const data = hasPlanData(view);
  const five = view.others.find((w) => w.window === "five_hour");
  // The 5-hour window first, then weekly, then weekly per model.
  const windows = [
    ...(five === undefined ? [] : [five]),
    ...(view.weekly === null ? [] : [view.weekly]),
    ...view.others.filter((w) => w.window !== "five_hour"),
  ];
  // Antigravity has an allowance per model group: Gemini's pair on one line, each other group's below.
  const grouped = kind === "antigravity" && view.others.some((w) => w.label.includes(" · "));
  if (grouped) windows.sort((a, b) => Number(a.label.includes(" · ")) - Number(b.label.includes(" · ")) || a.label.localeCompare(b.label));
  const use = (): void => {
    if (account === undefined) return;
    setRefused(null);
    void call((c) => c.SetDefaultAccount({ kind: account.kind, accountId: account.id })).then((r) => {
      if (!r.ok) setRefused("Could not switch to this account.");
    });
  };
  const note = refused ?? (check.kind === "note" ? check.text : null);
  return (
    <section
      data-testid={`rate-limits-account-${view.accountId}`}
      data-has-data={data}
      data-current={current}
      aria-label={`Plan limits: ${name}`}
      role="region"
      className={cn("min-w-0 rounded-panel border bg-surface", current ? "border-control-ring" : "border-sidebar-line")}
    >
      <div className={cn("flex flex-wrap items-center gap-x-7 gap-y-3 px-4.5 py-3.5 @3xl/usage:flex-nowrap", data ? "min-h-23" : "min-h-16")}>
        <div className="flex w-42.5 shrink-0 items-center gap-3" title={models.length === 0 ? undefined : models.join(", ")}>
          <AgentMark kind={kind} className="size-8 rounded-tile [&_svg]:size-4" />
          <div className="min-w-0">
            <h3 className="truncate text-ui-md font-semibold text-text" title={account?.identity?.email ?? name}>
              {name}
            </h3>
            {under === "" ? null : (
              <div data-testid={`usage-plan-agent-${view.accountId}`} className="mt-0.5 truncate text-ui-sm text-s3-muted">
                {under}
              </div>
            )}
          </div>
        </div>
        {windows.length > 0 ? (
          <div className={cn("order-last w-full min-w-0 gap-x-7 gap-y-3 @3xl/usage:order-none @3xl/usage:w-auto @3xl/usage:flex-1", grouped ? "grid grid-cols-2" : "flex flex-wrap")}>
            {windows.map((w) => (
              <WindowCell key={w.window} view={w} now={now} group={grouped && !w.label.includes(" · ") ? "Gemini" : undefined} />
            ))}
          </div>
        ) : (
          <div data-testid="usage-plan-empty" title={apiKey ? undefined : copy.noData} className="order-last flex w-full min-w-0 flex-1 items-center gap-3 text-ui-base text-s3-muted @3xl/usage:order-none">
            <span className="min-w-0 flex-1">{reportsNoPlan(kind) || apiKey ? copy.notAPlan : NO_DATA}</span>
            {account === undefined || apiKey || reportsNoPlan(kind) ? null : (
              <Button data-testid={`usage-check-now-${view.accountId}`} variant="outline" className={USAGE_BUTTON} disabled={check.kind === "running"} onClick={() => checks.run(account)}>
                <Icon name="refresh" size="sm" className={check.kind === "running" ? "animate-spin" : undefined} />
                {check.kind === "running" ? "Checking…" : "Check now"}
              </Button>
            )}
          </div>
        )}
        <div className="ml-auto flex w-18 shrink-0 justify-end">
          {account === undefined ? null : current ? (
            <span data-testid="usage-current-badge" className="inline-flex items-center gap-1.5 text-ui-base whitespace-nowrap text-text">
              <Icon name="check" size="sm" aria-hidden="true" />
              In use
            </span>
          ) : (
            <Button data-testid={`usage-use-${view.accountId}`} variant="outline" className={USAGE_BUTTON} aria-label={`Use ${name}`} title="New threads start on it" onClick={use}>
              Use
            </Button>
          )}
        </div>
      </div>
      <ExtraUsageLine extra={view.extra} overage={view.overage} />
      {note === null ? null : (
        <p role={refused !== null || (check.kind === "note" && check.failed) ? "alert" : undefined} className={cn("px-4.5 pb-3 text-ui-sm", refused !== null || (check.kind === "note" && check.failed) ? "text-status-danger" : "text-s3-muted")}>
          {note}
        </p>
      )}
    </section>
  );
}

/**
 * The signed-in accounts, a row each (only `accountId`'s when the panel is filtered), then any removed account
 * that still has windows. Relative times re-render once a minute while the panel is visible.
 */
export function PlanLeft({
  limits,
  extras,
  accountId,
  visible,
  accountNames,
  accountKinds,
  modelsByAccount,
  checks,
}: {
  readonly limits: ReadonlyArray<RateLimitStatus>;
  readonly extras: ReadonlyArray<ExtraUsage>;
  /** The panel's account filter; `null`: every account. */
  readonly accountId: string | null;
  readonly visible: boolean;
  /** Account id to display name (removed accounts included). */
  readonly accountNames: ReadonlyMap<string, string>;
  /** Account id to its provider (removed accounts included). */
  readonly accountKinds: ReadonlyMap<string, AccountKind>;
  /** Account id to the labels of the models its own turns used (P8c: account × model). */
  readonly modelsByAccount: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly checks: PlanChecks;
}) {
  const now = useMinuteNow(visible);
  const accounts = useAccounts();
  // An account that is not signed in has no plan to show, nor the last login's readings.
  const signedOut = new Set((accounts ?? []).filter((a) => !accountSignedIn(a)).map((a) => a.id));
  const shown = (id: string): boolean => !signedOut.has(id) && (accountId === null || id === accountId);
  const live = (accounts ?? [])
    .filter((a) => shown(a.id))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const views = planAccounts(
    live.map((a) => a.id),
    limits.filter((l) => shown(l.accountId)),
    extras.filter((e) => shown(e.accountId)),
    now,
  );
  const kindOf = (id: string): AccountKind => live.find((a) => a.id === id)?.kind ?? accountKinds.get(id) ?? "claude";
  return (
    <section data-testid="usage-rate-limits" aria-label="Accounts" className="flex flex-col gap-2.5">
      <h3 className="flex h-8 items-center text-ui-md font-semibold text-text">Accounts</h3>
      {views.length === 0 ? (
        <div data-testid="usage-plan-empty" className="flex min-h-16 items-center rounded-panel border border-sidebar-line bg-surface px-4.5 text-ui-base text-s3-muted">
          {accounts === null ? null : accountId === null ? NO_ACCOUNT : NOT_SIGNED_IN}
        </div>
      ) : (
        views.map((v) => (
          <AccountRow
            key={v.accountId}
            view={v}
            account={live.find((a) => a.id === v.accountId)}
            fallbackName={accountNames.get(v.accountId)}
            now={now}
            current={v.accountId === selectedAccountOf(accounts, kindOf(v.accountId))?.id}
            kind={kindOf(v.accountId)}
            models={modelsByAccount.get(v.accountId) ?? []}
            checks={checks}
          />
        ))
      )}
    </section>
  );
}
