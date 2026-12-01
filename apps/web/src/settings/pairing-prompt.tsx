import { PAIRING_COPY, type PairingRequest } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { formatCode } from "@/remote/pairing-screen";

/** The window event that brings a dismissed prompt back ("Review" in Settings → Remote access). */
const REOPEN_EVENT = "aftermath:pairing-prompt-reopen";
export const reopenPairingPrompt = (): void => {
  window.dispatchEvent(new Event(REOPEN_EVENT));
};

const whoLine = (request: PairingRequest): string =>
  `${request.kind === "owner" ? PAIRING_COPY.youAnotherMac : PAIRING_COPY.anotherPerson} · ${
    request.verification === "google" ? PAIRING_COPY.verifiedByGoogle : PAIRING_COPY.notVerified
  }`;

/**
 * The host owner's prompt (remote-access spec, "Pairing protocol", step 7), over whatever view is
 * open: the account (name, email, verification), "You (another Mac)" or "Another person", the
 * device and the comparison code; for another person, the projects to grant (none ticked). Approve
 * or Deny. Shown only on this Mac's own window (the RPCs are host-only). Dismissing it (Escape, the
 * overlay) is "later", never a Deny (review M6): the request stays pending, nothing counts toward the
 * three refusals, and Settings → Remote access offers "Review" to bring it back.
 */
export function PairingPrompt() {
  const [pending, setPending] = useState<PairingRequest | null>(null);
  const [grants, setGrants] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const workspace = useWorkspace();
  useEffect(() => {
    const reopen = () => setDismissed(null);
    window.addEventListener(REOPEN_EVENT, reopen);
    return () => window.removeEventListener(REOPEN_EVENT, reopen);
  }, []);

  useEffect(
    () =>
      onConnected((client) =>
        Stream.runForEach(client.WatchRemoteHost({}), (host) => Effect.sync(() => setPending(host.pairing?.pending ?? null))).pipe(
          // A remote window (Task 7) is not the host: this prompt simply stays away.
          Effect.ignore,
        ),
      ),
    [],
  );
  const requestId = pending?.requestId ?? null;
  useEffect(() => setGrants(new Set()), [requestId]);

  if (pending === null || dismissed === pending.requestId) return null;
  const decide = (decision: "approve" | "deny") => {
    setBusy(true);
    void call((c) => c.DecidePairing({ requestId: pending.requestId, decision, grants: [...grants] })).finally(() => setBusy(false));
  };
  const toggle = (projectId: string) =>
    setGrants((before) => {
      const next = new Set(before);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  const projects = workspace?.projects.map((e) => e.project) ?? [];

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : setDismissed(pending.requestId))}>
      <DialogContent data-testid="pairing-prompt" showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{PAIRING_COPY.promptTitle}</DialogTitle>
          <DialogDescription data-testid="pairing-prompt-who">{whoLine(pending)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1 text-sm">
          <span data-testid="pairing-prompt-account" className="text-text">
            {pending.account.email === null ? pending.account.name : `${pending.account.name} · ${pending.account.email}`}
          </span>
          <span data-testid="pairing-prompt-device" className="text-text-muted">
            {pending.deviceName}
          </span>
          {pending.previouslyRevoked ? (
            <span data-testid="pairing-prompt-revoked" className="text-xs text-danger">
              {PAIRING_COPY.previouslyRevoked}
            </span>
          ) : null}
        </div>
        <p data-testid="pairing-prompt-code" className="text-center font-mono text-3xl tracking-widest text-text tabular-nums">
          {formatCode(pending.code)}
        </p>
        {pending.kind === "person" ? (
          <fieldset data-testid="pairing-prompt-projects" className="flex flex-col gap-1.5">
            <legend className="mb-1 text-xs text-text-muted">{PAIRING_COPY.promptProjects}</legend>
            {projects.length === 0 ? <span className="text-xs text-text-muted">{PAIRING_COPY.promptNoProjects}</span> : null}
            {projects.map((p) => (
              <label key={p.id} className="flex items-center gap-2 text-sm text-text">
                <input type="checkbox" data-testid="pairing-prompt-project" data-project-id={p.id} checked={grants.has(p.id)} onChange={() => toggle(p.id)} />
                <span className="truncate">{p.name}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="pairing-prompt-deny" disabled={busy} onClick={() => decide("deny")}>
            {PAIRING_COPY.deny}
          </Button>
          <Button type="button" data-testid="pairing-prompt-approve" disabled={busy} onClick={() => decide("approve")}>
            {PAIRING_COPY.approve}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
