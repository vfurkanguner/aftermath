import type { TurnUsageView } from "@/data/thread-view";
import { memo, useId, useState } from "react";
import {
  formatCost,
  formatCostExact,
  formatDuration,
  formatPct,
  formatTokens,
  formatTokensExact,
} from "@/usage/format";

const SEPARATOR = " · ";
const UNKNOWN = "—";

/** Collapsed summary pieces joined by ` · `; empty pieces (no duration, unknown cache split) are omitted. */
const summary = (u: TurnUsageView): string => {
  const pieces = [
    `${formatTokens(u.inputTokens + u.outputTokens)} tokens`,
    formatCost(u.costUsd, u.costPartial),
    formatDuration(u.durationMs),
    u.cacheReadTokens === null || u.inputTokens === 0
      ? ""
      : `${formatPct(u.cacheReadTokens / u.inputTokens)} cached`,
  ];
  return pieces.filter((p) => p !== "").join(SEPARATOR);
};

const exactOrNone = (n: number | null): string => (n === null ? UNKNOWN : formatTokensExact(n));

/**
 * The per-turn usage footnote: one muted line that expands to the exact numbers. Memoised on the
 * turn's usage object; expand state is local and not persisted.
 */
export const TurnUsage = memo(function TurnUsage({ usage }: { usage: TurnUsageView }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const cost = formatCostExact(usage.costUsd);
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["Input", formatTokensExact(usage.inputTokens)],
    ["Cache read", exactOrNone(usage.cacheReadTokens)],
    ["Cache write", exactOrNone(usage.cacheCreationTokens)],
    ["Output", formatTokensExact(usage.outputTokens)],
    ["Cost", usage.costPartial && usage.costUsd !== null ? `≥ ${cost}` : cost],
    ["Duration", usage.durationMs === null ? UNKNOWN : formatDuration(usage.durationMs)],
    ["Model", usage.models.length === 0 ? UNKNOWN : usage.models.join(", ")],
  ];
  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        data-testid="turn-usage"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((o) => !o)}
        // min-h-6 meets the hit-target rule; the negative margin keeps the line's 16 px of flow.
        className="-my-1 inline-flex min-h-6 items-center text-xs text-text-muted hover:text-text"
      >
        {summary(usage)}
      </button>
      {open ? (
        <dl
          id={detailId}
          data-testid="turn-usage-detail"
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs text-text-muted"
        >
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt>{label}</dt>
              <dd className="tabular-nums text-text">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
});
