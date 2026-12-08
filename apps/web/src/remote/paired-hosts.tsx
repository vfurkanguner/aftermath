import { PAIRING_COPY, type PairedHost, UNPAIR_TIMEOUT_MS } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { LaptopIcon, PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "@/settings/row-note";
import { ConnectDialog } from "./connect-dialog";

/**
 * Settings → Other Macs (the client side): the hosts this Mac is paired with, each with Forget, and
 * `Pair with a Mac…`, which opens the Connect dialog (discovered hosts or a typed address).
 * Connect opens the host's own window (Task 7).
 */
export function PairedHostsSection() {
  const [hosts, setHosts] = useState<readonly PairedHost[]>([]);
  const [connecting, setConnecting] = useState(false);

  const refresh = useCallback(() => {
    void call((c) => c.ListPairedHosts({})).then((r) => {
      if (r.ok) setHosts(r.value);
    });
  }, []);
  useEffect(refresh, [refresh]);
  // Pairing follows the account (Task 10): a sign-out deletes every pairing once each host was told
  // (at most `UNPAIR_TIMEOUT_MS`), so the list is read again on every sign-in change and after that.
  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.AuthState({}), (state) =>
          Effect.sync(refresh).pipe(Effect.andThen(state.signedIn ? Effect.void : Effect.sleep(UNPAIR_TIMEOUT_MS).pipe(Effect.andThen(Effect.sync(refresh))))),
        ).pipe(Effect.ignore),
      ),
    [refresh],
  );

  const forget = (hostId: string) => void call((c) => c.ForgetHost({ hostId })).then(refresh);

  return (
    <Section
      data-testid="settings-paired-hosts"
      title={PAIRING_COPY.otherMacsTitle}
      description={PAIRING_COPY.otherMacsNote}
      actions={
        <Button data-testid="remote-add-mac" variant="secondary" size="sm" onClick={() => setConnecting(true)}>
          <Icon icon={PlusIcon} size="sm" />
          {PAIRING_COPY.addMac}
        </Button>
      }
    >
      {hosts.length === 0 ? (
        <RowNote>{PAIRING_COPY.noPairedHosts}</RowNote>
      ) : (
        hosts.map((h) => (
          <ListItem
            key={h.hostId}
            data-testid="paired-host-row"
            data-host-id={h.hostId}
            data-paired-as={h.pairedAs}
            className="rounded-none px-4 py-2.5"
            icon={<Icon icon={LaptopIcon} size="md" />}
            title={<span data-testid="paired-host-name">{h.name}</span>}
            trailing={
              <>
                <Button data-testid="paired-host-connect" variant="secondary" size="sm" onClick={() => void window.aftermathShell?.openRemoteWindow?.(h.hostId)}>
                  {PAIRING_COPY.connect}
                </Button>
                <Button data-testid="paired-host-forget" variant="danger" size="sm" onClick={() => forget(h.hostId)}>
                  {PAIRING_COPY.forget}
                </Button>
              </>
            }
          />
        ))
      )}
      <ConnectDialog
        open={connecting}
        onClose={() => {
          setConnecting(false);
          refresh();
        }}
        onPaired={refresh}
      />
    </Section>
  );
}
