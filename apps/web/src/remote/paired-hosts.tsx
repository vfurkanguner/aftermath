import { ADD_DEVICE_COPY, PAIRING_COPY, type PairedHost, UNPAIR_TIMEOUT_MS } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { call, onConnected } from "@/data/connection";
import { MachineTile } from "@/machines/machine-card";
import { PAIRED_HOSTS_CHANGED } from "./add-device-model";

/**
 * Settings → Other Macs (the client side), once there is one: the hosts this Mac is paired with, each with Connect
 * (the host's own window, Task 7) and Remove. Pairing a new one is Remote access's "Add a device"
 * (UI 14: one flow for phones, Macs and servers).
 */
export function PairedHostsSection() {
  const [hosts, setHosts] = useState<readonly PairedHost[]>([]);

  const refresh = useCallback(() => {
    void call((c) => c.ListPairedHosts({})).then((r) => {
      if (r.ok) setHosts(r.value);
    });
  }, []);
  useEffect(refresh, [refresh]);
  // UI 14: a Mac paired from the Add a device dialog (or the dialog closed) reads the list again.
  useEffect(() => {
    window.addEventListener(PAIRED_HOSTS_CHANGED, refresh);
    return () => window.removeEventListener(PAIRED_HOSTS_CHANGED, refresh);
  }, [refresh]);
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

  // Nothing paired: Machines (and Add a device) is where one is added.
  if (hosts.length === 0) return null;
  return (
    <Section data-testid="settings-paired-hosts" title={PAIRING_COPY.otherMacsTitle}>
      {hosts.map((h) => (
          <ListItem
            key={h.hostId}
            data-testid="paired-host-row"
            data-host-id={h.hostId}
            data-paired-as={h.pairedAs}
            className="rounded-none px-4 py-2.5"
            icon={<MachineTile icon="monitor" />}
            title={<span data-testid="paired-host-name">{h.name}</span>}
            trailing={
              <>
                <Button data-testid="paired-host-connect" variant="secondary" size="sm" onClick={() => void window.aftermathShell?.openRemoteWindow?.(h.hostId)}>
                  {PAIRING_COPY.connect}
                </Button>
                <Button data-testid="paired-host-forget" variant="quiet" size="sm" onClick={() => forget(h.hostId)}>
                  {ADD_DEVICE_COPY.remove}
                </Button>
              </>
            }
          />
      ))}
    </Section>
  );
}
