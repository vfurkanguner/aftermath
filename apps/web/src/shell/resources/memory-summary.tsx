import type { ResourceSnapshot, ResourceTotals } from "@aftermath/contracts";
import { HUE_SOLID } from "@/components/ui/hue";
import { cn } from "@/lib/utils";
import { footprint, formatBytes, legendParts } from "./resources-model";

/*
 * The Resources tab's head: "Memory  X / total RAM", the split legend (Aftermath · Agents ·
 * Terminals · Tests, Orphans when there are some) and the stacked bar of the same parts against the
 * machine's RAM. Colours are the categorical hues (theme tokens), one per part.
 */

const PART_COLOR: Readonly<Record<keyof ResourceTotals, string>> = {
  app: HUE_SOLID.blue,
  agents: HUE_SOLID.teal,
  terminals: "bg-text-muted",
  tests: HUE_SOLID.amber,
  orphans: HUE_SOLID.red,
};

export function MemorySummary({ snapshot }: { readonly snapshot: ResourceSnapshot }) {
  const parts = legendParts(snapshot.totals);
  const ram = Math.max(1, snapshot.totalMemBytes);
  return (
    <section aria-label="Memory" className="flex flex-col gap-3 px-4 py-3">
      <div className="flex items-baseline justify-between text-ui-base">
        <span className="font-medium text-text">Memory</span>
        <span data-testid="resources-memory-total" className="font-mono text-ui-sm tabular-nums text-text">
          {formatBytes(footprint(snapshot.totals))} <span className="text-text-muted">/ {formatBytes(snapshot.totalMemBytes)}</span>
        </span>
      </div>
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(0,1fr))] gap-3">
        {parts.map((p) => (
          <li key={p.key} data-testid={`resources-legend-${p.key}`} className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-1.5 truncate text-ui-sm text-text-muted">
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", PART_COLOR[p.key])} />
              {p.label}
            </span>
            <span className="font-mono text-ui-sm tabular-nums text-text">{formatBytes(p.bytes)}</span>
          </li>
        ))}
      </ul>
      <div
        role="img"
        aria-label={`Aftermath uses ${formatBytes(footprint(snapshot.totals))} of ${formatBytes(snapshot.totalMemBytes)}`}
        className="flex h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
      >
        {parts.map((p) => (
          <span key={p.key} className={cn("h-full", PART_COLOR[p.key])} style={{ width: `${Math.min(100, (p.bytes / ram) * 100)}%` }} />
        ))}
      </div>
    </section>
  );
}
