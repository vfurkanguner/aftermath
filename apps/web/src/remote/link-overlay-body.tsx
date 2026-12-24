import { LINK_COPY, pairingCopy, REMOTE_COPY, type RemoteLinkState } from "@aftermath/contracts";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ConnectionChip } from "./connection-chip";
import { LinkBar, useHasLinkPane } from "./link-bar";
import { remoteHost, useAccessRemoved, useRemoteLink } from "./remote-config";

type Ended = Exclude<RemoteLinkState, "online" | "connecting" | "reconnecting">;

/** Why this window can't be used any more, and what a person can do about it; `again`: pair once more. */
const ENDED: Readonly<Record<Ended, { readonly icon: IconName; readonly title: string; readonly note: string; readonly again?: string }>> = {
  removed: { icon: "lock", title: LINK_COPY.removed, note: LINK_COPY.removedNote, again: LINK_COPY.askForAccess },
  "host-signed-out": { icon: "account", title: LINK_COPY.hostSignedOut, note: LINK_COPY.hostSignedOutNote, again: LINK_COPY.pairAgain },
  "identity-changed": { icon: "lock", title: LINK_COPY.identityChanged, note: LINK_COPY.identityChangedNote, again: LINK_COPY.pairAgain },
  "version-mismatch": { icon: "refresh", title: LINK_COPY.versionMismatch, note: LINK_COPY.versionMismatchNote },
  "clock-skew": { icon: "warning", title: LINK_COPY.clockSkew, note: LINK_COPY.clockSkewNote },
};
const hasEnded = (state: RemoteLinkState): state is Ended => state in ENDED;

/** The card over the dimmed window. Nothing under it can be used, so it takes the focus. */
export function LinkEnded({ state, hostName }: { readonly state: Ended; readonly hostName: string }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), [state]);
  const { icon, title, note, again } = ENDED[state];
  const named = (text: string) => pairingCopy(text, { hostName });
  const show = (addMac: boolean) => void window.aftermathShell?.showMainWindow?.(addMac);
  return (
    <div data-testid="link-overlay" data-state={state} role="alertdialog" aria-modal="true" aria-labelledby="link-ended-title" aria-describedby="link-ended-note" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-8">
      <div className="flex w-full max-w-105 flex-col items-center rounded-dialog border border-sidebar-line bg-bg px-8 py-8 text-center shadow-lg">
        <span aria-hidden="true" className="flex size-12 items-center justify-center rounded-xl border border-sidebar-line bg-surface-2 text-text">
          <Icon name={icon} />
        </span>
        <h2 id="link-ended-title" className="mt-4.5 text-ui-lg font-semibold text-text">
          {named(title)}
        </h2>
        <p id="link-ended-note" className="mt-2 text-ui-base text-text-muted">
          {named(note)}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {again === undefined ? null : (
            <Button data-testid="link-pair-again" variant="chip" onClick={() => show(true)}>
              {again}
            </Button>
          )}
          <Button ref={first} data-testid="link-go-home" onClick={() => show(false)}>
            {LINK_COPY.goToMine}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function RemoteChromeInner() {
  const link = useRemoteLink();
  const removed = useAccessRemoved();
  const inPane = useHasLinkPane();
  const state = link?.state ?? "connecting";
  const hostName = link?.hostName ?? remoteHost()?.hostName ?? "";
  return (
    <>
      <ConnectionChip state={state} via={link?.via} />
      {hasEnded(state) ? <LinkEnded state={state} hostName={hostName} /> : null}
      <div className="absolute inset-x-0 top-10 z-40 flex flex-col">
        {removed.message === null ? null : (
          <div data-testid="access-removed-banner" role="alert" className="flex min-h-12 w-full items-center gap-3 border-b border-sidebar-line bg-surface px-4 py-2 text-ui-base text-text">
            <Icon name="lock" size="sm" className="shrink-0 text-text-muted" />
            <span className="min-w-0 flex-1">{removed.message}</span>
            <Button variant="quiet" size="sm" onClick={removed.dismiss}>
              {REMOTE_COPY.dismiss}
            </Button>
          </div>
        )}
        {inPane ? null : <LinkBar link={link} />}
      </div>
    </>
  );
}
