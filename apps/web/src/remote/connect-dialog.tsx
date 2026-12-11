import { type DiscoveredHost, PAIRING_COPY } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { onConnected } from "@/data/connection";
import { PairingScreen } from "./pairing-screen";

const PORT_MAX = 65535;
/** `host:port`, the host an IPv4 address or a name ([IPv6]:port too). */
const ADDRESS = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.-]+)):([0-9]{1,5})$/;

const parseAddress = (raw: string): { address: string; port: number } | null => {
  const m = ADDRESS.exec(raw.trim());
  if (m === null) return null;
  const port = Number(m[3]);
  if (port < 1 || port > PORT_MAX) return null;
  return { address: m[1] ?? m[2]!, port };
};

type Target = { readonly address: string; readonly port: number; readonly name: string | undefined };

/**
 * The client's Connect dialog (remote-access spec, Goal 3): the hosts discovery sees on this network
 * (`WatchDiscoveredHosts`, query-only), or a typed `host:port`. Picking one starts the pairing
 * screen; closing the dialog ends a pairing in progress.
 */
export function ConnectDialog({ open, onClose, onPaired }: { readonly open: boolean; readonly onClose: () => void; readonly onPaired: () => void }) {
  const [hosts, setHosts] = useState<readonly DiscoveredHost[]>([]);
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);

  useEffect(() => {
    if (!open) {
      setTarget(null);
      setHosts([]);
      return;
    }
    return onConnected((client) => Stream.runForEach(client.WatchDiscoveredHosts({}), (next) => Effect.sync(() => setHosts(next))));
  }, [open]);

  const connectTyped = () => {
    const parsed = parseAddress(typed);
    setInvalid(parsed === null);
    if (parsed !== null) setTarget({ ...parsed, name: undefined });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent data-testid="connect-dialog" showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{PAIRING_COPY.connectTitle}</DialogTitle>
          <DialogDescription>{PAIRING_COPY.otherMacsNote}</DialogDescription>
        </DialogHeader>
        {target !== null ? (
          <PairingScreen address={target.address} port={target.port} hostName={target.name} onPaired={onPaired} />
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-text-muted">{PAIRING_COPY.discoveredLabel}</span>
              {hosts.length === 0 ? (
                <p data-testid="connect-discovered-empty" className="text-sm text-text-muted">
                  {PAIRING_COPY.discoveredEmpty}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {hosts.map((h) => (
                    <li key={h.hostId}>
                      <button
                        type="button"
                        data-testid="discovered-host"
                        data-host-id={h.hostId}
                        disabled={h.addresses.length === 0}
                        onClick={() => setTarget({ address: h.addresses[0]!, port: h.port, name: h.name })}
                        className="flex w-full items-center justify-between rounded-md bg-surface-2 px-3 py-2 text-left text-sm text-text outline-none hover:bg-border focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        <span className="flex min-w-0 flex-col">
                          <span data-testid="discovered-host-name" className="truncate">
                            {h.name}
                          </span>
                          {/* Two Macs with one name: what tells them apart. */}
                          {h.hint !== undefined ? (
                            <span data-testid="discovered-host-hint" className="truncate text-xs text-text-muted">
                              {h.hint}
                            </span>
                          ) : null}
                        </span>
                        {h.paired ? <span className="text-xs text-text-muted">{PAIRING_COPY.paired}</span> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-text-muted">{PAIRING_COPY.addressLabel}</span>
              <div className="flex gap-2">
                <Input
                  data-testid="connect-address"
                  value={typed}
                  placeholder={PAIRING_COPY.addressPlaceholder}
                  spellCheck={false}
                  onChange={(e) => {
                    setTyped(e.target.value);
                    setInvalid(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") connectTyped();
                  }}
                />
                <Button type="button" data-testid="connect-address-go" disabled={typed.trim() === ""} onClick={connectTyped}>
                  {PAIRING_COPY.connect}
                </Button>
              </div>
              {invalid ? (
                <span data-testid="connect-address-invalid" className="text-xs text-danger">
                  {PAIRING_COPY.addressInvalid}
                </span>
              ) : null}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="connect-close" onClick={onClose}>
            {PAIRING_COPY.close}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
