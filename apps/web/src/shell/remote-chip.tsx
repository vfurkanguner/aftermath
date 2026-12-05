import { ACCOUNTS_COPY, pairingCopy, type RemoteConnected } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "@/data/connection";
import { openSettingsTab } from "@/settings/settings-store";

/** The accounts list sits in Settings › Remote access. */
const openRemoteSettings = (): void => openSettingsTab("remote");

/**
 * The host's title-bar chip (remote-access spec, "Host chrome"): `{n} connected: {names}` ("2
 * connected: you, Ayşe"), n counting devices and each account named once, the owner's own Macs as
 * "you". It opens Settings on Remote access, where the accounts list is. Only this Mac's own window shows it: a remote
 * window's `WatchRemoteHost` is refused (host-only), and nothing renders.
 */
export function RemoteChip() {
  const [connected, setConnected] = useState<readonly RemoteConnected[]>([]);
  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteHost({}), (host) => Effect.sync(() => setConnected(host.on ? host.connected : []))).pipe(Effect.ignore),
      ),
    [],
  );
  if (connected.length === 0) return null;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const c of connected) {
    if (seen.has(c.accountId)) continue;
    seen.add(c.accountId);
    names.push(c.owner ? ACCOUNTS_COPY.you : c.name);
  }
  return (
    <button
      type="button"
      data-testid="remote-chip"
      onClick={openRemoteSettings}
      className="no-drag rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted outline-none hover:text-text focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      {pairingCopy(ACCOUNTS_COPY.chip, { n: String(connected.length), names: names.join(", ") })}
    </button>
  );
}
