import { LINK_COPY, pairingCopy, REMOTE_COPY, type RemoteLinkHint, type RemoteLinkState } from "@aftermath/contracts";
import { useState } from "react";
import { Illustration } from "@/components/ui/illustration";
import { ConnectionChip } from "./connection-chip";
import { isRemoteWindow, localCall, remoteHost, useAccessRemoved, useRemoteLink } from "./remote-config";

/** What the window says while its link is not online. */
const COPY_OF: Readonly<Record<Exclude<RemoteLinkState, "online">, string>> = {
  connecting: LINK_COPY.connecting,
  reconnecting: LINK_COPY.reconnecting,
  removed: LINK_COPY.removed,
  "host-signed-out": LINK_COPY.hostSignedOut,
  "identity-changed": LINK_COPY.identityChanged,
  "version-mismatch": LINK_COPY.versionMismatch,
  "clock-skew": LINK_COPY.clockSkew,
};
/** States where the window cannot work until someone acts: they cover the window. */
const BLOCKING: ReadonlySet<RemoteLinkState> = new Set(["removed", "host-signed-out", "identity-changed", "version-mismatch", "clock-skew"]);

/**
 * A paired host's window: the link overlay (connecting, reconnecting, or what the user must do), and
 * the `Access to {project} was removed` banner. Nothing at all in this Mac's own window.
 */
export function LinkOverlay({ state, hostName, hint }: { readonly state: RemoteLinkState; readonly hostName: string; readonly hint?: RemoteLinkHint | undefined }) {
  if (state === "online") return null;
  const text = pairingCopy(COPY_OF[state], { hostName });
  const blocking = BLOCKING.has(state);
  // Task 8 fix round 1 (M4): a link that keeps failing may be a host that reset and moved; Forget is offered, nothing is final.
  if (!blocking && hint === "maybe-reset")
    return (
      <div data-testid="link-overlay" data-state={state} data-hint={hint} role="status" className="flex w-full flex-col items-center gap-1 bg-surface-2 px-4 py-2 text-center text-sm text-text-muted">
        <span>{text}</span>
        <ResetHint hostName={hostName} />
      </div>
    );
  return (
    <div
      data-testid="link-overlay"
      data-state={state}
      role={blocking ? "alertdialog" : "status"}
      className={
        blocking
          ? "absolute inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-bg/90 px-8 text-center text-sm text-text"
          : "w-full bg-surface-2 px-4 py-2 text-center text-sm text-text-muted"
      }
    >
      {/* UI 9: a window that cannot work until someone acts shows the offline illustration; the
          passing connecting line stays a quiet banner. */}
      {blocking ? <Illustration data-testid="link-overlay-illustration" name="error" size="md" /> : null}
      <span className="max-w-md">{text}</span>
    </div>
  );
}

/** The reset hint's Forget asks once before it deletes the pairing (fix round 2). */
function ResetHint({ hostName }: { readonly hostName: string }) {
  const [confirming, setConfirming] = useState(false);
  if (confirming)
    return (
      <span data-testid="link-forget-confirm-row" className="flex items-center gap-2">
        {pairingCopy(LINK_COPY.forgetConfirm, { hostName })}
        <button type="button" data-testid="link-forget-confirm" className="text-danger underline" onClick={() => void localCall((c) => c.ForgetWindowHost({}))}>
          {LINK_COPY.forget}
        </button>
        <button type="button" data-testid="link-forget-cancel" className="text-text underline" onClick={() => setConfirming(false)}>
          {LINK_COPY.forgetCancel}
        </button>
      </span>
    );
  return (
    <span data-testid="link-reset-hint" className="flex items-center gap-2">
      {pairingCopy(LINK_COPY.maybeReset, { hostName })}
      <button type="button" data-testid="link-forget" className="text-text underline" onClick={() => setConfirming(true)}>
        {LINK_COPY.forget}
      </button>
    </span>
  );
}

/** Mounted once in `App`: renders only in a paired host's window. */
export function RemoteChrome() {
  if (!isRemoteWindow()) return null;
  return <RemoteChromeInner />;
}

function RemoteChromeInner() {
  const link = useRemoteLink();
  const removed = useAccessRemoved();
  const host = remoteHost();
  const state = link?.state ?? "connecting";
  const hostName = link?.hostName ?? host?.hostName ?? "";
  return (
    <>
      <ConnectionChip state={state} via={link?.via} />
      {BLOCKING.has(state) ? <LinkOverlay state={state} hostName={hostName} /> : null}
      {/* One stack under the title bar: the removal banner first, the connecting line below it, never on top of it. */}
      <div className="absolute inset-x-0 top-7 z-50 flex flex-col">
        {removed.message === null ? null : (
          <div data-testid="access-removed-banner" role="alert" className="flex w-full items-center justify-center gap-3 bg-surface-2 px-4 py-2 text-sm text-text">
            <span>{removed.message}</span>
            <button type="button" className="text-text-muted underline" onClick={removed.dismiss}>
              {REMOTE_COPY.dismiss}
            </button>
          </div>
        )}
        {BLOCKING.has(state) ? null : <LinkOverlay state={state} hostName={hostName} hint={link?.hint} />}
      </div>
    </>
  );
}
