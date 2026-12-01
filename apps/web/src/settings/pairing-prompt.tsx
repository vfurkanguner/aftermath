import { PAIRING_COPY, type PairingRequest } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { formatCode } from "@/remote/pairing-screen";

const whoLine = (request: PairingRequest): string =>
  `${request.kind === "owner" ? PAIRING_COPY.youAnotherMac : PAIRING_COPY.anotherPerson} · ${
    request.verification === "google" ? PAIRING_COPY.verifiedByGoogle : PAIRING_COPY.notVerified
  }`;

/**
 * The host owner's prompt (remote-access spec, "Pairing protocol", step 7), over whatever view is
 * open: the account (name, email, verification), "You (another Mac)" or "Another person", the
 * device and the comparison code; for another person, the projects to grant (none ticked). Approve
 * or Deny. Shown only on this Mac's own window (the RPCs are host-only).
 */
export function PairingPrompt() {
  const [pending, setPending] = useState<PairingRequest | null>(null);
  const [grants, setGrants] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const workspace = useWorkspace();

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

  if (pending === null) return null;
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
    <Dialog open onOpenChange={(next) => (next ? undefined : decide("deny"))}>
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
