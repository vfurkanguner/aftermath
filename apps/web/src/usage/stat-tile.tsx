import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";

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
    <Card {...attrs} className="min-w-0 gap-1 p-4">
      <div className="text-ui-sm text-text-muted">{label}</div>
      <div data-value title={value} className="truncate text-ui-title font-semibold text-text tabular-nums">
        {value}
      </div>
      {sub !== undefined ? <div title={sub} className="truncate text-ui-sm text-text-muted tabular-nums">{sub}</div> : null}
      {children}
    </Card>
  );
}
