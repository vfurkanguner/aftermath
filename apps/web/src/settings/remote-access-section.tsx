import { REMOTE_COPY, type RemoteHostState } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { ActionButton, Row, Section, Switch } from "./controls";

/** On and not discoverable (lost advert, retrying or given up), or Off because On could not advertise. */
const problemCopy = (host: RemoteHostState): string => {
  if (host.problem === "advert-retrying") return REMOTE_COPY.advertRetrying;
  return host.on ? REMOTE_COPY.advertLost : REMOTE_COPY.advertFailed;
};


/**
 * Settings → Remote access (host side): On/Off, this Mac's name and its LAN port. On needs this
 * Mac's owner signed in (Settings → Sign-in); a sign-out turns it off on the server, and this row
 * follows `WatchRemoteHost`.
 */
export function RemoteAccessSection() {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(
    () =>
      onConnected((client) =>
        Effect.all(
          [
            Stream.runForEach(client.WatchRemoteHost({}), (next) => Effect.sync(() => setHost(next))),
            Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => setSignedIn(next.signedIn))),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
    [],
  );

  const toggle = (on: boolean) => {
    setBusy(true);
    setFailed(null);
    void call((c) => c.SetRemoteAccess({ on }))
      .then((r) => {
        if (r.ok) return;
        const advert = (r.error as { reason?: unknown }).reason === "advert-failed";
        // An advert failure shows as the host's own problem below; anything else, by action.
        if (!advert) setFailed(on ? REMOTE_COPY.turnOnFailed : REMOTE_COPY.turnOffFailed);
      })
      .finally(() => setBusy(false));
  };

  const on = host?.on === true;
  return (
    <Section testId="settings-remote" title={REMOTE_COPY.sectionTitle} note={REMOTE_COPY.sectionNote}>
      <Row label={REMOTE_COPY.switchLabel}>
        <Switch
          testId="remote-access-switch"
          label={REMOTE_COPY.switchLabel}
          checked={on}
          disabled={busy || host === null || (!signedIn && !on)}
          onChange={toggle}
        />
      </Row>
      {!signedIn ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-note" className="text-xs text-text-muted">
            {REMOTE_COPY.signInFirst}
          </span>
        </div>
      ) : null}
      {failed !== null ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-failed" className="text-xs text-danger">
            {failed}
          </span>
        </div>
      ) : null}
      {host?.problem != null ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-problem" data-problem={host.problem} className="text-xs text-danger">
            {problemCopy(host)}
          </span>
        </div>
      ) : null}
      {host?.notice != null ? (
        <div className="flex items-center justify-between gap-2 px-4 pb-2">
          <span data-testid="remote-access-notice" data-notice={host.notice} className="text-xs text-danger">
            {REMOTE_COPY.identityReset}
          </span>
          <ActionButton testId="remote-access-notice-dismiss" onClick={() => void call((c) => c.DismissRemoteNotice({}))}>
            {REMOTE_COPY.dismiss}
          </ActionButton>
        </div>
      ) : null}
      <Row label={REMOTE_COPY.hostNameLabel}>
        <span data-testid="remote-host-name" className="truncate text-xs text-text-muted">
          {host?.hostName ?? ""}
        </span>
      </Row>
      <Row label={REMOTE_COPY.portLabel}>
        <span data-testid="remote-port" className="text-xs text-text-muted tabular-nums">
          {host?.port === null || host === null ? REMOTE_COPY.noPortYet : String(host.port)}
        </span>
      </Row>
    </Section>
  );
}
