import type { ResourceGroup } from "@aftermath/contracts";
import { StatusDot } from "@/components/ui/status";
import { GroupActions } from "./resources-table";
import { formatBytes, formatUptime } from "./resources-model";

/*
 * The PTYs tab: every live terminal with its workspace, folder, uptime and memory; Open shows its
 * panel (when this window has one), Close ends it (the terminal's own close).
 */

export function PtysList({ terminals, now, onChanged }: { readonly terminals: ReadonlyArray<ResourceGroup>; readonly now: number; readonly onChanged: () => void }) {
  if (terminals.length === 0) return <p className="px-4 py-3 text-ui-sm text-text-muted">No live terminals.</p>;
  return (
    <ul aria-label="Terminals" data-testid="resources-ptys" className="flex flex-col py-1">
      {terminals.map((t) => (
        <li key={t.id} data-testid={`resources-pty-${t.id}`} className="group/row flex items-center gap-3 px-4 py-2 hover:bg-surface">
          <StatusDot tone="success" className="size-1.5" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-ui-sm text-text">
              {t.label}
              {t.projectName === null ? null : <span className="text-text-muted"> · {t.projectName}</span>}
            </span>
            <span className="truncate font-mono text-ui-xs text-text-muted" title={t.cwd ?? undefined}>
              {t.cwd ?? "—"}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
            <GroupActions group={t} onDone={onChanged} />
          </span>
          <span className="w-14 shrink-0 text-right font-mono text-ui-xs tabular-nums text-text-muted">{formatUptime(now - t.startedAt)}</span>
          <span className="w-16 shrink-0 text-right font-mono text-ui-xs tabular-nums text-text">{formatBytes(t.rssBytes)}</span>
        </li>
      ))}
    </ul>
  );
}
