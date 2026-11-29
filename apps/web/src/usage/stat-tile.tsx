import type { ReactNode } from "react";

/** A numbers-first card: a muted label, one big value, a muted line below. */
export function StatTile({
  label,
  value,
  sub,
  attrs,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly sub?: string;
  /** `data-testid` and other `data-*` attributes on the card. */
  readonly attrs: Readonly<Record<`data-${string}`, string | undefined>>;
  readonly children?: ReactNode;
}) {
  return (
    <div {...attrs} className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-surface px-4 py-3">
      <div className="text-xs text-text-muted">{label}</div>
      <div data-value title={value} className="truncate text-2xl text-text tabular-nums">
        {value}
      </div>
      {sub !== undefined ? <div title={sub} className="truncate text-xs text-text-muted tabular-nums">{sub}</div> : null}
      {children}
    </div>
  );
}

/** A thin horizontal meter, `ratio` 0 to 1. */
export function Meter({
  ratio,
  label,
  className,
}: {
  readonly ratio: number | null;
  readonly label: string;
  /** The fill colour class. */
  readonly className: string;
}) {
  const track = "h-1 w-full overflow-hidden rounded-full bg-surface-2";
  // A meter needs a value: with none, an empty track that is not announced as one.
  if (ratio === null) return <div aria-hidden className={track} />;
  const pct = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={track}
    >
      <div className={`h-full rounded-full ${className}`} style={{ width: `${pct}%` }} />
    </div>
  );
}
