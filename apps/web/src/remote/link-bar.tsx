import { LINK_COPY, pairingCopy, type RemoteLink } from "@aftermath/contracts";
import { type ComponentType, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { localCall, remoteHost, useRemoteLink } from "./remote-config";

/*
 * A host's window while the link to its host is down but may come back: one bar under the tabs that
 * says so, what still happens there, and "Try now".
 */

/** The panes that show the bar now; with none open the window shows it once at its top (`link-overlay-body.tsx`). */
let panes = 0;
const listeners = new Set<() => void>();
const count = (by: number): void => {
  panes += by;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const useHasLinkPane = (): boolean => useSyncExternalStore(subscribe, () => panes > 0);

/** How long "Try now" stays busy: the dial's own result shows as the bar going away. */
const TRY_MS = 1500;

export function LinkBar({ link }: { readonly link: RemoteLink | null }) {
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (!trying) return;
    const timer = setTimeout(() => setTrying(false), TRY_MS);
    return () => clearTimeout(timer);
  }, [trying]);
  const state = link?.state ?? "connecting";
  if (state !== "connecting" && state !== "reconnecting") return null;
  const hostName = link?.hostName ?? remoteHost()?.hostName ?? "";
  const named = (text: string) => pairingCopy(text, { hostName });
  const down = state === "reconnecting";
  return (
    <div data-testid="link-overlay" data-state={state} {...(link?.hint === undefined ? {} : { "data-hint": link.hint })} role="status" className="shrink-0 border-b border-sidebar-line bg-surface text-ui-base">
      <div className="flex min-h-12 items-center gap-2.5 px-4 py-2">
        <Spinner className="text-text" />
        <span data-testid="link-title" className="shrink-0 font-medium text-text">
          {named(down ? LINK_COPY.reconnecting : LINK_COPY.connecting)}
        </span>
        <span className="min-w-0 flex-1 truncate text-text-muted">{down ? LINK_COPY.reconnectingNote : null}</span>
        {down ? (
          <Button data-testid="link-try-now" variant="quiet" size="sm" disabled={trying} onClick={() => (setTrying(true), void localCall((c) => c.RetryLink({})))}>
            {LINK_COPY.tryNow}
          </Button>
        ) : null}
      </div>
      {link?.hint === "maybe-reset" ? <ResetHint hostName={hostName} /> : null}
    </div>
  );
}

/** Never online for a while: the host may have been reset, and only pairing again helps. */
function ResetHint({ hostName }: { readonly hostName: string }) {
  const [confirming, setConfirming] = useState(false);
  const named = (text: string) => pairingCopy(text, { hostName });
  return (
    <div data-testid={confirming ? "link-forget-confirm-row" : "link-reset-hint"} className="flex items-center gap-2 px-4 pb-2 pl-10 text-ui-sm text-text-muted">
      <span className="min-w-0 flex-1">{named(confirming ? LINK_COPY.forgetConfirm : LINK_COPY.maybeReset)}</span>
      {confirming ? (
        <>
          <Button data-testid="link-forget-cancel" variant="quiet" size="sm" onClick={() => setConfirming(false)}>
            {LINK_COPY.forgetCancel}
          </Button>
          <Button data-testid="link-forget-confirm" variant="danger" size="sm" onClick={() => void localCall((c) => c.ForgetWindowHost({}))}>
            {LINK_COPY.forget}
          </Button>
        </>
      ) : (
        <Button data-testid="link-forget" variant="quiet" size="sm" onClick={() => setConfirming(true)}>
          {LINK_COPY.forget}
        </Button>
      )}
    </div>
  );
}

function PaneBar() {
  useEffect(() => {
    count(1);
    return () => count(-1);
  }, []);
  return <LinkBar link={useRemoteLink()} />;
}

/** Each dock panel under the bar (a host's window only). */
export const withLinkBar = <T extends Readonly<Record<string, unknown>>>(panels: T): T =>
  Object.fromEntries(
    Object.entries(panels).map(([kind, panel]) => {
      const Panel = panel as ComponentType<object>;
      const Barred = (props: object) => (
        <div className="flex h-full min-h-0 flex-col">
          <PaneBar />
          <div className="min-h-0 flex-1">
            <Panel {...props} />
          </div>
        </div>
      );
      return [kind, Barred];
    }),
  ) as T;
