import { PAIRING_COPY, type PairedHost } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { call } from "@/data/connection";
import { ActionButton, Row, Section } from "@/settings/controls";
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

  const forget = (hostId: string) => void call((c) => c.ForgetHost({ hostId })).then(refresh);

  return (
    <Section testId="settings-paired-hosts" title={PAIRING_COPY.otherMacsTitle} note={PAIRING_COPY.otherMacsNote}>
      {hosts.length === 0 ? (
        <Row label={PAIRING_COPY.noPairedHosts} />
      ) : (
        hosts.map((h) => (
          <div key={h.hostId} data-testid="paired-host-row" data-host-id={h.hostId} data-paired-as={h.pairedAs} className="flex items-center justify-between gap-4 px-4 py-2.5">
            <span data-testid="paired-host-name" className="truncate text-[13px] text-text">
              {h.name}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <ActionButton testId="paired-host-connect" onClick={() => void window.aftermathShell?.openRemoteWindow?.(h.hostId)}>
                {PAIRING_COPY.connect}
              </ActionButton>
              <ActionButton testId="paired-host-forget" danger onClick={() => forget(h.hostId)}>
                {PAIRING_COPY.forget}
              </ActionButton>
            </div>
          </div>
        ))
      )}
      <div className="flex justify-end px-4 py-2.5">
        <ActionButton testId="remote-add-mac" onClick={() => setConnecting(true)}>
          {PAIRING_COPY.addMac}
        </ActionButton>
      </div>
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
