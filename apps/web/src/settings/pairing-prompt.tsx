import type { PairingRequest } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "@/data/connection";
import { lazyComponent } from "@/lib/lazy-component";
import type { PairingPromptDialogProps } from "./pairing-prompt-dialog";

/** The window event that brings a dismissed prompt back ("Review" in Settings → Remote access). */
const REOPEN_EVENT = "aftermath:pairing-prompt-reopen";
export const reopenPairingPrompt = (): void => {
  window.dispatchEvent(new Event(REOPEN_EVENT));
};

const LazyPairingPromptDialog = lazyComponent<PairingPromptDialogProps>(() =>
  import("./pairing-prompt-dialog").then((m) => m.PairingPromptDialog),
);

/**
 * Lightweight listener shell mounted at the app root: subscribes only to `WatchRemoteHost` (no
 * `useWorkspace()` subscription while idle) and lazy-loads the pairing dialog only when a request
 * is active.
 */
export function PairingPrompt() {
  const [pending, setPending] = useState<PairingRequest | null>(null);
  const [closesAt, setClosesAt] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    const reopen = () => setDismissed(null);
    window.addEventListener(REOPEN_EVENT, reopen);
    return () => window.removeEventListener(REOPEN_EVENT, reopen);
  }, []);

  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteHost({}), (host) =>
          Effect.sync(() => {
            setPending(host.pairing?.pending ?? null);
            setClosesAt(host.pairing?.closesAt ?? null);
          }),
        ).pipe(Effect.ignore),
      ),
    [],
  );

  if (pending === null || dismissed === pending.requestId) return null;
  return <LazyPairingPromptDialog pending={pending} closesAt={closesAt} onDismiss={setDismissed} />;
}
