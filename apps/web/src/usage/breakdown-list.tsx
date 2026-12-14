import type { UsageTotals } from "@aftermath/contracts";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatCost, formatTokens } from "./format";

export interface BreakdownRow {
  readonly key: string;
  readonly label: string;
  /** Muted text after the label (a thread's project). */
  readonly sub?: string;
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
 * One breakdown card. The share bar is relative to the list's largest row: by known cost when
 * the list has any, otherwise by tokens.
 */
export function BreakdownList({
  testId,
  title,
  rows,
  wide = false,
}: {
  readonly testId: string;
  readonly title: string;
  readonly rows: ReadonlyArray<BreakdownRow>;
  /** Spans every column of the panel's breakdown grid. */
  readonly wide?: boolean;
}) {
  const byCost = rows.some((r) => (r.totals.costUsd ?? 0) > 0);
  const measure = (t: UsageTotals): number => (byCost ? (t.costUsd ?? 0) : totalTokens(t));
  const max = rows.reduce((m, r) => Math.max(m, measure(r.totals)), 0);
  return (
    // The title is the first child and every row a direct child after it (the specs read rows so).
    <Card
      data-testid={testId}
      role="region"
      aria-label={title}
      className={cn("min-w-0 rounded-2xl px-2 pt-4 pb-2", wide && "col-span-full")}
    >
      <h3 className="mb-2 px-2 text-ui-sm font-medium text-text-muted">{title}</h3>
      {rows.length === 0 ? (
        <div className="px-2 py-2 text-ui-base text-text-muted">Nothing in this range</div>
      ) : (
        rows.map((r) => {
          const share = max > 0 ? measure(r.totals) / max : 0;
          // Measured by cost, a row whose cost is unknown has no bar: its cost reads `—`, not zero.
          const unmeasured = byCost && r.totals.costUsd === null;
          const body = (
            <>
              <div className="flex items-baseline gap-3 text-ui-base">
                {/* Its full text on hover: a narrow window truncates it (UI audit: truncated-no-name). */}
                <span className="min-w-0 flex-1 truncate text-text" title={r.sub !== undefined ? `${r.label} ${r.sub}` : r.label}>
                  {r.label}
                  {r.sub !== undefined ? <span className="ml-2 text-text-muted">{r.sub}</span> : null}
                </span>
                <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{formatTokens(totalTokens(r.totals))}</span>
                <span className="min-w-16 shrink-0 text-right font-mono text-ui-sm text-text tabular-nums">{costText(r.totals)}</span>
              </div>
              {unmeasured ? (
                <div data-share="unknown" className="h-0.5 w-full" />
              ) : (
                <div className="h-0.5 w-full rounded-full bg-border">
                  <div className="h-full rounded-full bg-text/70" style={{ width: `${Math.round(share * 100)}%` }} />
                </div>
              )}
            </>
          );
          const cls = "flex w-full flex-col gap-1.5 rounded-md px-2 py-2 text-left";
          return r.onOpen !== undefined ? (
            <button key={r.key} type="button" {...r.attrs} onClick={r.onOpen} className={cn(cls, "hover:bg-surface-2")}>
              {body}
            </button>
          ) : (
            <div key={r.key} {...r.attrs} className={cls}>
              {body}
            </div>
          );
        })
      )}
    </Card>
  );
}
