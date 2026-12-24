import type { UsageTotals } from "@aftermath/contracts";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { cn } from "@/lib/utils";
import { formatCost, formatTokens } from "./format";

export interface BreakdownRow {
  readonly key: string;
  readonly label: string;
  /** Muted text after the label (a thread's project; an account's plan and models). */
  readonly sub?: string;
  /** The provider's logo before the label (a model's agent, an account's kind). */
  readonly agent?: string;
  readonly totals: UsageTotals;
  /** A row with this is a button. */
  readonly onOpen?: () => void;
  readonly attrs?: Readonly<Record<`data-${string}`, string | undefined>>;
}

export const totalTokens = (t: UsageTotals): number => t.inputTokens + t.outputTokens;
/** `≥` only when some turns have a cost and some do not. */
export const costText = (t: UsageTotals): string =>
  formatCost(t.costUsd, t.costUsd !== null && t.unknownCostTurns > 0);

/**
 * One breakdown card (UI v3 `UsageSlack`: a 14 px card, its bold title, rows of a label and the
 * spend in mono over a 3 px share line). The share bar is relative to the list's largest row: by known cost when
 * the list has any, otherwise by tokens.
 */
export function BreakdownList({
  testId,
  title,
  rows,
  wide = false,
  plain = false,
  className,
}: {
  readonly testId: string;
  readonly title: string;
  readonly rows: ReadonlyArray<BreakdownRow>;
  /** Spans every column of the panel's breakdown grid. */
  readonly wide?: boolean;
  /** Only names and amounts, beside the chart ("By account"); the rest is on hover. */
  readonly plain?: boolean;
  readonly className?: string;
}) {
  const byCost = rows.some((r) => (r.totals.costUsd ?? 0) > 0);
  const measure = (t: UsageTotals): number => (byCost ? (t.costUsd ?? 0) : totalTokens(t));
  const max = rows.reduce((m, r) => Math.max(m, measure(r.totals)), 0);
  return (
    // The title is the first child and every row a direct child after it (the specs read rows so).
    <section
      data-testid={testId}
      role="region"
      aria-label={title}
      className={cn("flex min-w-0 flex-col gap-3 rounded-panel border border-sidebar-line bg-surface p-4", wide && "col-span-full", plain && "gap-4.5", className)}
    >
      <h3 className={plain ? "text-ui-sm text-s3-muted" : "ml-0.5 text-ui-base font-bold text-text"}>{title}</h3>
      {rows.length === 0 ? (
        <div className="text-ui-base text-s3-muted">Nothing in this range</div>
      ) : (
        rows.map((r) => {
          const share = max > 0 ? measure(r.totals) / max : 0;
          // Measured by cost, a row whose cost is unknown has no bar: its cost reads `—`, not zero.
          const unmeasured = byCost && r.totals.costUsd === null;
          const body = (
            <>
              <div className="flex min-w-0 items-center gap-2 text-ui-base">
                {r.agent === undefined || plain ? null : <BrandLogo id={agentLogoId(r.agent)} size="sm" className="shrink-0" />}
                {/* Its full text on hover: a narrow window truncates it (UI audit: truncated-no-name). */}
                <span data-label className="min-w-0 flex-1 truncate text-text" title={[r.label, r.sub, plain ? `${formatTokens(totalTokens(r.totals))} tokens` : undefined].filter((s) => s !== undefined).join(" · ")}>
                  {r.label}
                  {r.sub !== undefined && !plain ? <span className="ml-2 text-s3-muted">{r.sub}</span> : null}
                </span>
                {plain ? null : <span className="shrink-0 text-ui-sm text-s3-muted tabular-nums">{formatTokens(totalTokens(r.totals))}</span>}
                <span className={plain ? "shrink-0 text-text tabular-nums" : "min-w-14 shrink-0 text-right font-mono text-ui-sm text-text tabular-nums"}>{costText(r.totals)}</span>
              </div>
              {unmeasured ? (
                <div data-share="unknown" className="h-0.75 w-full" />
              ) : (
                <div className={cn("w-full rounded-full", plain ? "h-1 bg-s3-fill-2" : "h-0.75 bg-s3-fill")}>
                  <div className={cn("h-full rounded-full", plain ? "bg-text" : "bg-text-muted")} style={{ width: `${Math.round(share * 100)}%` }} />
                </div>
              )}
            </>
          );
          const cls = cn("flex w-full flex-col text-left", plain ? "gap-2" : "gap-1");
          return r.onOpen !== undefined ? (
            <button key={r.key} type="button" {...r.attrs} onClick={r.onOpen} className={cn(cls, "-mx-1.5 w-auto rounded-md px-1.5 py-1 hover:bg-s3-fill")}>
              {body}
            </button>
          ) : (
            <div key={r.key} {...r.attrs} className={cls}>
              {body}
            </div>
          );
        })
      )}
    </section>
  );
}
