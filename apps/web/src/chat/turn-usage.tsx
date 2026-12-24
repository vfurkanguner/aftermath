import type { TurnUsageView } from "@/data/thread-view";
import { memo, useId, useState } from "react";
import { cn } from "@/lib/utils";
import { useAgo } from "./turn-chrome";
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

const LINE_CLASS = "inline-flex min-h-6.5 items-center rounded-sm px-1 text-ui-base text-text-muted";

/**
 * Under a finished turn: when it ended ("6m ago"). Where the turn's usage is known the time opens
 * it, and its title is the short version. Memoised on the turn's usage object; expand state is
 * local and not persisted.
 */
export const TurnUsage = memo(function TurnUsage({ usage, endedAt }: { usage: TurnUsageView | null; endedAt: number | undefined }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const ago = useAgo(endedAt);
  if (usage === null) {
    return ago === null ? null : (
      <span data-testid="turn-time" title={new Date(endedAt!).toLocaleString()} className={LINE_CLASS}>
        {ago}
      </span>
    );
  }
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
  const short = summary(usage);
  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        data-testid="turn-usage"
        aria-expanded={open}
        aria-controls={detailId}
        aria-label={ago === null ? undefined : `${ago}. This turn used ${short}`}
        title={short}
        onClick={() => setOpen((o) => !o)}
        className={cn(LINE_CLASS, "outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring")}
      >
        {ago ?? "Usage"}
      </button>
      {open ? (
        <dl
          id={detailId}
          data-testid="turn-usage-detail"
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 px-1 text-ui-sm text-text-muted"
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
