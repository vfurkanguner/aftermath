import { LINK_COPY, type RemoteLinkState, type RouteKind, TAILNET_COPY } from "@aftermath/contracts";
import { cn } from "@/lib/utils";

/**
 * A paired host's window: the title-bar chip that says how this window reaches its host. The words
 * are the spec's (`LAN · not encrypted`: a sniffer on the network reads what this window shows); the
 * dot and `data-state` follow the link (green online, amber while connecting, red when it needs you).
 * Over a tailnet route (Tailscale spec) it says `Tailscale · encrypted by WireGuard` instead; over a
 * relayed route (AFT-546), `Relayed · encrypted by Noise`.
 */
export function ConnectionChip({ state, via }: { readonly state: RemoteLinkState; readonly via?: RouteKind | undefined }) {
  const tone = state === "online" ? "bg-ok" : state === "connecting" || state === "reconnecting" ? "bg-warn" : "bg-danger";
  return (
    <div className="no-drag pointer-events-auto absolute right-12 top-1 z-30 flex items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted">
      <span aria-hidden className={cn("size-1.5 rounded-full", tone)} />
      <span data-testid="connection-chip" data-state={state} data-via={via ?? "lan"}>
        {via === "tailnet" ? TAILNET_COPY.chip : via === "direct" ? LINK_COPY.directChip : via === "relay" ? LINK_COPY.relayChip : LINK_COPY.chip}
      </span>
    </div>
  );
}
