import { REMOTE_COPY, type RemoteHostState } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { call, onConnected } from "@/data/connection";
import { Row, Section, Switch } from "./controls";

const TITLE = "Remote access";
const NOTE = "Let your other Macs, and people you approve, use Aftermath on this Mac over the local network.";
const LABEL_SWITCH = "Remote access";
const LABEL_HOST_NAME = "This Mac";
const LABEL_PORT = "Port";
const COPY_FAILED = "Could not turn on remote access. Try again.";
const COPY_NO_PORT = "Chosen when first turned on";

/**
 * Settings → Remote access (host side): On/Off, this Mac's name and its LAN port. On needs this
 * Mac's owner signed in (Settings → Sign-in); a sign-out turns it off on the server, and this row
 * follows `WatchRemoteHost`.
 */
export function RemoteAccessSection() {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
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
    setFailed(false);
    void call((c) => c.SetRemoteAccess({ on }))
      .then((r) => setFailed(!r.ok))
      .finally(() => setBusy(false));
  };

  const on = host?.on === true;
  return (
    <Section testId="settings-remote" title={TITLE} note={NOTE}>
      <Row label={LABEL_SWITCH}>
        <Switch
          testId="remote-access-switch"
          label={LABEL_SWITCH}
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
      {failed ? (
        <div className="px-4 pb-2">
          <span data-testid="remote-access-failed" className="text-xs text-danger">
            {COPY_FAILED}
          </span>
        </div>
      ) : null}
      <Row label={LABEL_HOST_NAME}>
        <span data-testid="remote-host-name" className="truncate text-xs text-text-muted">
          {host?.hostName ?? ""}
        </span>
      </Row>
      <Row label={LABEL_PORT}>
        <span data-testid="remote-port" className="text-xs text-text-muted tabular-nums">
          {host?.port === null || host === null ? COPY_NO_PORT : String(host.port)}
        </span>
      </Row>
    </Section>
  );
}
