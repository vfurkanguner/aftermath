import { LINK_COPY, type RemoteLinkState } from "@aftermath/contracts";
import { cn } from "@/lib/utils";

/**
 * A paired host's window: the title-bar chip that says how this window reaches its host. The words
 * are the spec's (`LAN · not encrypted`: a sniffer on the network reads what this window shows); the
 * dot and `data-state` follow the link (green online, amber while connecting, red when it needs you).
 */
export function ConnectionChip({ state }: { readonly state: RemoteLinkState }) {
  const tone = state === "online" ? "bg-ok" : state === "connecting" || state === "reconnecting" ? "bg-warn" : "bg-danger";
  return (
    <div className="no-drag pointer-events-auto absolute right-12 top-1 z-30 flex items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
      <span aria-hidden className={cn("size-1.5 rounded-full", tone)} />
      <span data-testid="connection-chip" data-state={state}>
        {LINK_COPY.chip}
      </span>
    </div>
  );
}
