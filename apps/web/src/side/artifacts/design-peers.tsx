import type { DesignPeer, GrantedScreen } from "@aftermath/contracts";
import { AgentLogoMark } from "@/components/agent-logo";
import { Avatar } from "@/components/ui/avatar";
import { type Hue, HUE_TEXT, HUE_TINT, hueOf } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { CanvasView } from "./canvas-view";

/*
 * The others on a design's canvas: their pointers, the screens they took or are drawing, and who
 * is there at all. Each keeps one colour while they are there.
 */

const SHOWN = 5;
const hueOfPeer = (p: DesignPeer): Hue => hueOf(p.key);

/** The name to show for one of them. */
export const peerName = (p: DesignPeer, selfIsOwner: boolean, agentLabel: (agent: NonNullable<DesignPeer["agent"]>) => string): string =>
  p.agent !== null ? agentLabel(p.agent) : p.isOwner ? (selfIsOwner ? "You, in another window" : "Owner") : (p.name ?? "Someone");

/** Over the canvas: outlines and pointers on the open page. */
export function PeerMarks({ peers, nameOf, page, screens, view }: { peers: readonly DesignPeer[]; nameOf: (p: DesignPeer) => string; page: string; screens: readonly GrantedScreen[]; view: CanvasView | null }) {
  if (view === null || peers.length === 0) return null;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {peers.map((p) =>
        screens
          .filter((s) => p.screens.includes(s.id))
          .map((s) => (
            <div
              key={`${p.key} ${s.id}`}
              data-testid="design-peer-screen"
              data-screen={s.id}
              className={cn("absolute rounded-lg border-2 border-current", HUE_TEXT[hueOfPeer(p)])}
              style={{ left: view.x + s.x * view.scale - 3, top: view.y + s.y * view.scale - 3, width: s.width * view.scale + 6, height: s.height * view.scale + 6 }}
            >
              <span className={cn("absolute top-full right-0 mt-1 max-w-full truncate rounded-md px-1.5 py-0.5 text-ui-xs", HUE_TINT[hueOfPeer(p)])}>{p.agent === null ? nameOf(p) : `${nameOf(p)} is drawing`}</span>
            </div>
          )),
      )}
      {peers.map((p) =>
        p.at === null || p.at.page !== page ? null : (
          <div
            key={p.key}
            data-testid="design-peer-cursor"
            className={cn("absolute top-0 left-0 flex items-start transition-transform duration-75 ease-linear motion-reduce:transition-none", HUE_TEXT[hueOfPeer(p)])}
            style={{ transform: `translate(${view.x + p.at.x * view.scale}px, ${view.y + p.at.y * view.scale}px)` }}
          >
            <Icon name="cursor" />
            <span className={cn("mt-3 rounded-md px-1.5 py-0.5 text-ui-xs whitespace-nowrap", HUE_TINT[hueOfPeer(p)])}>{nameOf(p)}</span>
          </div>
        ),
      )}
    </div>
  );
}

/** Who is there; a press goes to where they are. */
export function PeerList({ peers, nameOf, onGo }: { peers: readonly DesignPeer[]; nameOf: (p: DesignPeer) => string; onGo: (p: DesignPeer) => void }) {
  if (peers.length === 0) return null;
  const more = peers.length - SHOWN;
  return (
    <ul aria-label="Also here" data-testid="design-peers" className="absolute top-3 right-3 flex items-center gap-1 rounded-full border border-menu-border bg-menu-bg p-1 shadow-menu">
      {peers.slice(0, SHOWN).map((p) => (
        <li key={p.key} className="flex">
          <button
            type="button"
            data-testid="design-peer"
            title={nameOf(p)}
            aria-label={`Go to ${nameOf(p)}`}
            onClick={() => onGo(p)}
            className="flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {p.agent === null ? (
              <Avatar name={nameOf(p)} hue={hueOfPeer(p)} size="xs" />
            ) : (
              <span className={cn("flex size-5 items-center justify-center rounded-full", HUE_TINT[hueOfPeer(p)])}>
                <AgentLogoMark agent={p.agent} size="sm" />
              </span>
            )}
          </button>
        </li>
      ))}
      {more > 0 ? <li className="px-1 text-ui-xs text-text-muted">+{more}</li> : null}
    </ul>
  );
}
